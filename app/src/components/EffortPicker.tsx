import { useEffect, useRef, useState } from "react";
import type { EffortLevel, Session, SwitchHarness, SwitchModelGroup } from "../lib/api";
import { effortLabel } from "../lib/chatdoc";
import { errorText, type ServerLink } from "../lib/connection";
import { currentSwitchHarness, isModelOptionActive } from "./ModelPicker";

export const CLAUDE_AGY_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra"];

const MENU_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
};

/** Plain human label for an effort option inside the EffortPicker menu. */
export function effortMenuLabel(level: string): string {
  const s = level.trim().toLowerCase();
  if (s in MENU_LABELS) return MENU_LABELS[s as EffortLevel];
  return s ? s.charAt(0).toUpperCase() + s.slice(1) : "";
}

/** Normalizes a raw effort string to lowercase, or undefined when blank. */
export function normalizeEffort(effort: string | undefined): string | undefined {
  const s = effort?.trim().toLowerCase();
  return s || undefined;
}

/** True when `currentEffort` matches `level` after lowercase normalization. */
export function isEffortActive(currentEffort: string | undefined, level: EffortLevel): boolean {
  return normalizeEffort(currentEffort) === level;
}

/** Resolves supported effort levels from GET /models, checking the active model option first, then harness map or fallback. */
export function effortsForResponse(
  res: { groups?: SwitchModelGroup[]; efforts?: Partial<Record<SwitchHarness, EffortLevel[]>> } | null | undefined,
  harness: SwitchHarness,
  session?: Pick<Session, "kind" | "harness" | "model" | "pill">,
  label?: string,
): EffortLevel[] {
  if (session && Array.isArray(res?.groups)) {
    const activeLabel = label ?? session.pill?.text ?? "";
    for (const g of res.groups) {
      for (const opt of g.options) {
        if (isModelOptionActive(session, activeLabel, opt) && Array.isArray(opt.efforts) && opt.efforts.length > 0) {
          return opt.efforts;
        }
      }
    }
  }
  const listed = res?.efforts?.[harness];
  if (Array.isArray(listed)) return listed;
  // Older blimpd omitted `efforts` from GET /models: Claude, Antigravity, and Codex accept the 5 base levels.
  if (res?.efforts === undefined && (harness === "claude" || harness === "antigravity" || harness === "codex")) {
    return [...CLAUDE_AGY_EFFORTS];
  }
  return [];
}

/** Trigger button and upward menu for changing a chat session's effort level. */
export function EffortPicker(props: {
  link: ServerLink;
  session: Session;
  label?: string;
  currentEffort?: string;
  onSwitched?: () => void;
}) {
  const { link, session, label, currentEffort } = props;
  const [open, setOpen] = useState(false);
  const [efforts, setEfforts] = useState<EffortLevel[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const rootRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const reqId = useRef(0);

  const switching = session.switch?.state === "writing" || session.switch?.state === "swapping";
  const disabledReason = switching
    ? "Switching models…"
    : session.state === "working"
      ? "Wait for the reply to finish"
      : session.prompt || session.state === "waiting"
        ? "Answer the prompt first"
        : null;

  const curHarness = currentSwitchHarness(session);

  useEffect(() => {
    setEfforts(null);
    setOpen(false);
    setError(null);
  }, [link.api]);

  useEffect(() => {
    reqId.current++;
    setEfforts(null);
    setLoading(false);
  }, [curHarness, session.model, label]);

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
        setEfforts(effortsForResponse(res, curHarness, session, label));
        setLoading(false);
      },
      (e) => {
        if (reqId.current !== id) return;
        setError(errorText(e));
        setLoading(false);
      },
    );
  };

  const choose = async (level: EffortLevel) => {
    if (busy) return;
    if (isEffortActive(currentEffort, level)) {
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
      await api.switchSession(session.name, {
        kind: session.kind,
        effort: level,
        ...(currentEffort && { currentEffort }),
      });
      setOpen(false);
      props.onSwitched?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div ref={rootRef} className="effort-picker">
      <button
        ref={btnRef}
        type="button"
        className="chat-ctx-effort effort-picker-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!!disabledReason}
        title={disabledReason ?? "Switch effort"}
        onClick={toggle}
      >
        <span>{effortLabel(currentEffort) ?? "Effort"}</span>
        <svg className="model-picker-chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div
          className="model-menu effort-menu"
          role="menu"
          aria-label="Effort"
          onKeyDown={(e) => {
            if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
            const items = [...e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')];
            if (!items.length) return;
            e.preventDefault();
            const cur = items.indexOf(document.activeElement as HTMLButtonElement);
            const next = e.key === "ArrowDown" ? (cur + 1) % items.length : (cur - 1 + items.length) % items.length;
            items[next]?.focus();
          }}
        >
          {error && (
            <div className="model-menu-error" role="alert">
              {error}
            </div>
          )}
          {loading && !efforts && <div className="model-menu-note">Loading…</div>}
          {efforts && efforts.length === 0 && !loading && !error && (
            <div className="model-menu-note">Not available for this model</div>
          )}
          {efforts?.map((level) => {
            const active = isEffortActive(currentEffort, level);
            return (
              <button
                key={level}
                type="button"
                role="menuitem"
                className="model-opt"
                aria-current={active ? "true" : undefined}
                disabled={busy}
                onClick={() => void choose(level)}
              >
                <span className="model-opt-check" aria-hidden>
                  {active ? "✓" : ""}
                </span>
                <span className="model-opt-label">{effortMenuLabel(level)}</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
