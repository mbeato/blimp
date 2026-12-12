import { useMemo } from "react";
import type { Session, SwitchHarness, SwitchModelGroup, SwitchModelOption } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { onPickerMenuKeyDown, usePickerMenu } from "./usePickerMenu";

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

export function PickerChevron() {
  return (
    <svg className="model-picker-chev" width="10" height="10" viewBox="0 0 10 10" aria-hidden>
      <path d="M2 3.5l3 3 3-3" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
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
  const picker = usePickerMenu({
    link,
    session,
    parseModels: (res) => (Array.isArray(res?.groups) ? res.groups : []),
    onSwitched: props.onSwitched,
  });

  const curHarness = currentSwitchHarness(session);
  const orderedGroups = useMemo(
    () => (picker.data ? orderSwitchGroups(picker.data, curHarness) : []),
    [picker.data, curHarness],
  );

  const choose = (opt: SwitchModelOption) =>
    picker.runSwitch(isModelOptionActive(session, label, opt), {
      kind: opt.kind,
      ...(opt.model !== undefined && { model: opt.model }),
      ...(props.currentEffort && { currentEffort: props.currentEffort }),
    });

  const curFamily = harnessFamily(curHarness);

  return (
    <div ref={picker.rootRef} className="model-picker">
      <button
        ref={picker.btnRef}
        type="button"
        className="chat-ctx-model model-picker-btn"
        aria-haspopup="menu"
        aria-expanded={picker.open}
        disabled={!!picker.disabledReason}
        title={picker.disabledReason ?? "Switch model"}
        onClick={picker.toggle}
      >
        <span>{picker.switching ? "Switching…" : label}</span>
        <PickerChevron />
      </button>
      {picker.open && (
        <div className="model-menu" role="menu" aria-label="Models" onKeyDown={onPickerMenuKeyDown}>
          {picker.error && (
            <div className="model-menu-error" role="alert">
              {picker.error}
            </div>
          )}
          {picker.loading && !picker.data && <div className="model-menu-note">Loading models…</div>}
          {picker.data && orderedGroups.length === 0 && !picker.loading && !picker.error && (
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
                      disabled={picker.busy}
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
