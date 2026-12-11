import { useEffect, useMemo, useRef, useState } from "react";
import type { Session, SwitchHarness, SwitchModelGroup, SwitchModelOption } from "../lib/api";
import { errorText, type ServerLink } from "../lib/connection";

const CLAUDE_FAMILIES = ["fable", "opus", "sonnet", "haiku"] as const;

export function currentSwitchHarness(session: Pick<Session, "kind" | "harness">): SwitchHarness {
  if (
    session.harness === "antigravity" ||
    session.harness === "glm" ||
    session.harness === "claude" ||
    session.harness === "codex"
  ) {
    return session.harness;
  }
  if (session.kind === "antigravity") return "antigravity";
  if (session.kind === "claude-glm") return "glm";
  if (session.kind === "codex") return "codex";
  return "claude";
}

export function harnessFamily(h: SwitchHarness): "claude" | "antigravity" | "codex" {
  return h === "glm" ? "claude" : h;
}

function matchesModel(sessionModel: string, opt: SwitchModelOption, harness: Session["harness"]): boolean {
  const cur = sessionModel.trim().toLowerCase();
  const target = (opt.model ?? "").trim().toLowerCase();
  if (!cur || !target) return false;
  if (cur === target) return true;
  if (harness === "claude" || opt.kind === "claude") {
    const clean = cur.replace(/\[1m\]$/i, "");
    const curShort = CLAUDE_FAMILIES.find((n) => clean.includes(n)) ?? clean.slice(0, 24);
    const targetShort = CLAUDE_FAMILIES.find((n) => target.includes(n)) ?? target.slice(0, 24);
    return curShort === targetShort;
  }
  if (harness === "antigravity" || opt.kind === "antigravity") {
    const norm = (s: string) => s.replace(/(?:-tiered)?-(?:low|medium|high|xhigh)$/i, "");
    return norm(cur) === norm(target);
  }
  if (harness === "codex" || opt.kind === "codex") {
    const norm = (s: string) => s.replace(/[\s-]+/g, "");
    return norm(cur) === norm(target);
  }
  return false;
}

export function isModelOptionActive(
  session: Pick<Session, "kind" | "harness" | "model" | "pill">,
  label: string,
  opt: SwitchModelOption,
): boolean {
  if (session.kind !== opt.kind) return false;
  if (!opt.model) return true;
  if (typeof session.model === "string" && session.model.trim()) {
    return matchesModel(session.model, opt, session.harness);
  }
  const pillText = session.pill?.text ?? label;
  return !!pillText && pillText === opt.pill;
}

export function orderSwitchGroups(groups: SwitchModelGroup[], harness: SwitchHarness): SwitchModelGroup[] {
  const first: SwitchModelGroup[] = [];
  const rest: SwitchModelGroup[] = [];
  for (const g of groups) (g.harness === harness ? first : rest).push(g);
  return [...first, ...rest];
}

export function ModelPicker(props: {
  link: ServerLink;
  session: Session;
  label: string;
  hasMessages: boolean;
  currentEffort?: string;
  onSwitched?: () => void;
}) {
  const { link, session, label, hasMessages } = props;
  const [open, setOpen] = useState(false);
  const [groups, setGroups] = useState<SwitchModelGroup[] | null>(null);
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

  useEffect(() => {
    setGroups(null);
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

  const curHarness = currentSwitchHarness(session);
  const orderedGroups = useMemo(() => (groups ? orderSwitchGroups(groups, curHarness) : []), [groups, curHarness]);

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
        setGroups(Array.isArray(res?.groups) ? res.groups : []);
        setLoading(false);
      },
      (e) => {
        if (reqId.current !== id) return;
        setError(errorText(e));
        setLoading(false);
      },
    );
  };

  const choose = async (opt: SwitchModelOption) => {
    if (busy) return;
    if (isModelOptionActive(session, label, opt)) {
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
        kind: opt.kind,
        ...(opt.model !== undefined && { model: opt.model }),
        ...(props.currentEffort && { currentEffort: props.currentEffort }),
      });
      setOpen(false);
      props.onSwitched?.();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const curFamily = harnessFamily(curHarness);

  return (
    <div ref={rootRef} className="model-picker">
      <button
        ref={btnRef}
        type="button"
        className="chat-ctx-model model-picker-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={!!disabledReason}
        title={disabledReason ?? "Switch model"}
        onClick={toggle}
      >
        <span>{switching ? "Switching…" : label}</span>
        <svg className="model-picker-chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
          <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div
          className="model-menu"
          role="menu"
          aria-label="Models"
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
          {loading && !groups && <div className="model-menu-note">Loading models…</div>}
          {groups && orderedGroups.length === 0 && !loading && !error && (
            <div className="model-menu-note">No models available</div>
          )}
          {orderedGroups.map((g) => {
            const viaHandoff = hasMessages && curFamily !== harnessFamily(g.harness);
            return (
              <div key={g.harness} className="model-group" role="group" aria-label={g.label}>
                <div className="model-group-head">
                  <span>{g.label}</span>
                  {viaHandoff && <span className="model-group-tag">via handoff</span>}
                </div>
                {g.options.map((opt) => {
                  const active = isModelOptionActive(session, label, opt);
                  return (
                    <button
                      key={`${opt.kind}:${opt.model ?? ""}`}
                      type="button"
                      role="menuitem"
                      className="model-opt"
                      aria-current={active ? "true" : undefined}
                      disabled={busy}
                      onClick={() => void choose(opt)}
                    >
                      <span className="model-opt-check" aria-hidden>
                        {active ? "✓" : ""}
                      </span>
                      <span className="model-opt-label">{opt.label}</span>
                    </button>
                  );
                })}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
