import type { RelevancePing } from "../lib/api";
import { overlapHarnessLabel } from "../lib/work";

// Subtle dismissible single-line strip shown at the top of an open session ONLY when a related
// sibling session finished a turn with a relevant finding or contract change (blimpd's pings.ts).
export function RelevanceBanner(props: {
  pings?: RelevancePing[];
  dismissedIds?: ReadonlySet<string>;
  liveSessions?: ReadonlySet<string>;
  onDismiss: (id: string) => void;
  onSwitch: (sessionName: string) => void;
}) {
  const visible = (props.pings ?? []).filter((p) => !p.dismissed && !props.dismissedIds?.has(p.id));
  const top = visible[0];
  if (!top) return null;

  const h = overlapHarnessLabel(top.fromHarness);
  const where = [h, top.fromBranch].filter(Boolean).join(", ");
  const peer = top.fromTitle && top.fromTitle !== top.from ? `${top.fromTitle} (${top.from})` : top.from;
  const extra = visible.length > 1 ? ` (+${visible.length - 1} more)` : "";
  const canSwitch = !props.liveSessions || props.liveSessions.has(top.from);
  const tooltip = visible
    .map((p) => {
      const label = [overlapHarnessLabel(p.fromHarness), p.fromBranch].filter(Boolean).join(", ");
      return `${p.from} (${label}): ${p.text}`;
    })
    .join("\n");

  return (
    <div className="ping-banner" role="status" title={tooltip}>
      <span className="ping-banner-text">
        <strong>Heads-up</strong> · From {peer} ({where}): {top.text}
        {extra}
      </span>
      {canSwitch && (
        <button type="button" className="ping-switch" onClick={() => props.onSwitch(top.from)}>
          Switch to {top.from}
        </button>
      )}
      <button
        type="button"
        className="tab-close"
        aria-label="Dismiss sibling heads-up"
        onClick={() => props.onDismiss(top.id)}
      >
        ×
      </button>
    </div>
  );
}
