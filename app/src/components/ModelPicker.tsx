import { ModelAdvice } from "./ModelAdvice";
import { MultiplayerContext } from "../lib/multiplayer";
import { useContext, useEffect, useMemo, useState } from "react";
import { ApiError } from "../lib/api";
import type { Session, SwitchHarness, SwitchModelGroup, SwitchModelOption } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { onPickerMenuKeyDown, usePickerMenu } from "./usePickerMenu";
import { HarnessLogo } from "./HarnessLogo";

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
  handoff?: (option: SwitchModelOption) => Promise<void>;
}) {
  const { link, session, label, hasMessages, handoff } = props;
  const picker = usePickerMenu({
    link,
    session,
    parseModels: (res) => {
      const groups = Array.isArray(res?.groups) ? res.groups : [];
      if (!handoff) return groups;
      return groups.map(g => ({ ...g, options: g.options.filter(o =>
        ["claude", "codex", "antigravity"].includes(o.kind)) })).filter(g => g.options.length);
    },
    onSwitched: props.onSwitched,
  });

  const multi = useContext(MultiplayerContext);
  const curHarness = currentSwitchHarness(session);
  // Installed CLIs can still lack a verified project account. Check each
  // alternative once per menu opening. Launch also rechecks the exact model.
  const [accounts, setAccounts] = useState<Record<string, string>>({});
  const checkGroups = handoff && picker.open && !picker.loading ? picker.data : null;
  useEffect(() => {
    const api = link.api;
    if (!api || !checkGroups) return;
    let closed = false;
    for (const { harness } of checkGroups) {
      if (harness === curHarness) continue;
      const update = (status: string) => {
        if (!closed) setAccounts(prev => ({ ...prev, [harness]: status }));
      };
      void api.checkProject(harness).then(() => update(""), e => {
        if (!(e instanceof ApiError) || ![403, 409].includes(e.status)) return update("Unavailable");
        update(e.message.startsWith("No verified ") ? "Setup required" : "Check login");
      });
    }
    return () => { closed = true; setAccounts({}); };
  }, [checkGroups, curHarness, link.api]);
  const orderedGroups = useMemo(
    () => (picker.data ? orderSwitchGroups(picker.data, curHarness) : []),
    [picker.data, curHarness],
  );

  const choose = (opt: SwitchModelOption) =>
    picker.runSwitch(isModelOptionActive(session, label, opt), {
      kind: opt.kind,
      ...(opt.model !== undefined && { model: opt.model }),
      ...(props.currentEffort && { currentEffort: props.currentEffort }),
    }, handoff ? () => handoff(opt) : undefined);

  const curFamily = harnessFamily(curHarness);

  return (
    <div ref={picker.rootRef} className="model-picker">
      <button
        ref={picker.btnRef}
        type="button"
        className="chat-ctx-model model-picker-btn"
        aria-haspopup="menu"
        aria-expanded={picker.open}
        aria-label={handoff ? "Switch model" : undefined}
        disabled={!!picker.disabledReason}
        title={picker.disabledReason ?? "Switch model"}
        onClick={picker.toggle}
      >
        {handoff && <HarnessLogo harness={curHarness} />}
        <span>{picker.switching || picker.busy ? "Switching…" : label}</span>
        <PickerChevron />
      </button>
      {picker.open && (
        <div className="model-menu" role="menu" aria-label="Models" onKeyDown={onPickerMenuKeyDown}>
          {(!multi || session.project) && <ModelAdvice link={link} session={session} dir={session.dir} />}
          {picker.error && (
            <div className="model-menu-error" role="alert">
              {picker.error}
            </div>
          )}
          {picker.loading && !picker.data && <div className="model-menu-note">Loading models…</div>}
          {picker.data && orderedGroups.length === 0 && !picker.loading && !picker.error && (
            <div className="model-menu-note">No models available</div>
          )}
          {handoff && orderedGroups.length > 0 && <div className="model-menu-note">Switching starts a linked session with recent shared messages.</div>}
          {orderedGroups.map((g) => {
            const viaHandoff = !handoff && hasMessages && curFamily !== harnessFamily(g.harness);
            const status = handoff && g.harness !== curHarness ? accounts[g.harness] ?? "Checking…" : "";
            return (
              <div key={g.harness} className="model-group" role="group" aria-label={g.label}>
                <div className="model-group-head">
                  <span>{handoff && <HarnessLogo harness={g.harness} />} {g.label}</span>
                  {viaHandoff && <span className="model-group-tag">via handoff</span>}
                  {status && (multi && status !== "Checking…" ?
                    <button type="button" className="model-group-tag link-button" aria-label={"Manage " + (g.harness === "codex" ? "Codex" : g.label)}
                      onClick={() => { picker.toggle(); multi.manageAccount(g.harness); }}>{status} →</button> :
                    <span className="model-group-tag" role="status">{status}</span>)}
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
                      disabled={picker.busy || !!status}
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
