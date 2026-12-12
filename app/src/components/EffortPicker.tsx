import { useEffect } from "react";
import type { EffortLevel, Session, SwitchHarness, SwitchModelGroup } from "../lib/api";
import { effortLabel } from "../lib/chatdoc";
import type { ServerLink } from "../lib/connection";
import { currentSwitchHarness, isModelOptionActive, PickerChevron } from "./ModelPicker";
import { onPickerMenuKeyDown, usePickerMenu } from "./usePickerMenu";

export const CLAUDE_AGY_EFFORTS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
export const EFFORT_LEVELS: readonly EffortLevel[] = ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

const MENU_LABELS: Record<EffortLevel, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra high",
  max: "Max",
  ultra: "Ultra",
  persistent: "Persistent",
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
  const curHarness = currentSwitchHarness(session);
  const picker = usePickerMenu({
    link,
    session,
    parseModels: (res) => effortsForResponse(res, curHarness, session, label),
    onSwitched: props.onSwitched,
  });

  useEffect(() => {
    picker.invalidate();
  }, [picker.invalidate, curHarness, session.model, label]);

  const choose = (level: EffortLevel) =>
    picker.runSwitch(isEffortActive(currentEffort, level), {
      kind: session.kind,
      effort: level,
      ...(currentEffort && { currentEffort }),
    });

  return (
    <div ref={picker.rootRef} className="effort-picker">
      <button
        ref={picker.btnRef}
        type="button"
        className="chat-ctx-effort effort-picker-btn"
        aria-haspopup="menu"
        aria-expanded={picker.open}
        disabled={!!picker.disabledReason}
        title={picker.disabledReason ?? "Switch effort"}
        onClick={picker.toggle}
      >
        <span>{effortLabel(currentEffort) ?? "Effort"}</span>
        <PickerChevron />
      </button>
      {picker.open && (
        <div className="model-menu effort-menu" role="menu" aria-label="Effort" onKeyDown={onPickerMenuKeyDown}>
          {picker.error && (
            <div className="model-menu-error" role="alert">
              {picker.error}
            </div>
          )}
          {picker.loading && !picker.data && <div className="model-menu-note">Loading…</div>}
          {picker.data && picker.data.length === 0 && !picker.loading && !picker.error && (
            <div className="model-menu-note">Not available for this model</div>
          )}
          {picker.data?.map((level) => {
            const active = isEffortActive(currentEffort, level);
            return (
              <button
                key={level}
                type="button"
                role="menuitem"
                className="model-opt"
                aria-current={active ? "true" : undefined}
                disabled={picker.busy}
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
