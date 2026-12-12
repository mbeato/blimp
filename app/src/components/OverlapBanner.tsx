import { useState } from "react";
import type { Overlap } from "../lib/api";
import { overlapHarnessLabel, overlapSignature, overlapTooltip, primaryOverlap } from "../lib/work";

// Compact dismissible single-line warning strip shown at the top of an open session ONLY when it
// collides on files or merge-conflicts with a live sibling session in the same git repository.
export function OverlapBanner(props: {
  overlaps?: Overlap[];
  dismissedSig?: string;
  onDismiss?: (sig: string) => void;
  onSwitch: (sessionName: string) => void;
}) {
  const { overlaps, onSwitch } = props;
  const [localDismissed, setLocalDismissed] = useState("");
  const top = primaryOverlap(overlaps);
  if (!top || !overlaps?.length) return null;
  const sig = overlapSignature(overlaps);
  const dismissed = props.onDismiss ? props.dismissedSig : localDismissed;
  if (dismissed === sig) return null;

  const h = overlapHarnessLabel(top.withHarness);
  const where = [h, top.withBranch].filter(Boolean).join(", ");
  const files = top.files.slice(0, 3).join(", ") + (top.files.length > 3 ? ` (+${top.files.length - 3})` : "");
  const peer = top.withTitle && top.withTitle !== top.with ? `${top.withTitle} (${top.with})` : top.with;
  const verb =
    top.kind === "merge-conflict"
      ? `Merge conflict with ${peer} (${where}) on`
      : top.kind === "same-checkout"
        ? `Same-checkout edit with ${peer} (${where}) on`
        : `Also edited in ${peer} (${where}):`;
  const extra = overlaps.length > 1 ? ` (+${overlaps.length - 1} more)` : "";
  const isConflict = top.kind === "merge-conflict";

  return (
    <div className={"overlap-banner" + (isConflict ? " conflict" : "")} role="status" title={overlapTooltip(overlaps)}>
      <span className="overlap-banner-text">
        <strong>{isConflict ? "Conflict" : "Overlap"}</strong> · {verb} <code>{files}</code>
        {extra}
      </span>
      <button type="button" className="overlap-switch" onClick={() => onSwitch(top.with)}>
        Switch to {top.with}
      </button>
      <button
        type="button"
        className="tab-close"
        aria-label="Dismiss overlap warning"
        onClick={() => (props.onDismiss ? props.onDismiss(sig) : setLocalDismissed(sig))}
      >
        ×
      </button>
    </div>
  );
}
