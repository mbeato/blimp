import { memo, useEffect, useState } from "react";
import type { Job } from "../lib/api";
import type { DiffPreview, ToolMessage } from "../lib/chat";
import { clockTime, formatDuration, type ChangedFile, type ModelChange, type ModelSwatch, type TurnFooterInfo } from "../lib/chatdoc";
import { Icon } from "./ChatIcons";

// Inline diff preview for a single edit/write tool call or a file edited several times in one turn.
export function DiffBlock(props: { diffs: DiffPreview[]; onOpenPath?: (path: string) => void }) {
  const { diffs, onOpenPath } = props;
  if (!diffs.length) return null;
  const first = diffs[0];
  const lines: string[] = [];
  let totalMore = 0;
  for (let i = 0; i < diffs.length; i++) {
    const d = diffs[i];
    if (i > 0 && d.lines.length > 0 && !d.lines[0].startsWith("@@")) lines.push("@@ ... @@");
    lines.push(...d.lines);
    if (d.more) totalMore += d.more;
  }
  return (
    <div className="chat-diff">
      {onOpenPath && (
        <div className="chat-diff-head">
          <span className="chat-diff-file" title={first.path}>
            {first.file}
          </span>
          <button type="button" className="chat-diff-open" onClick={() => onOpenPath(first.path)}>
            Open file
          </button>
        </div>
      )}
      <div className="chat-diff-lines">
        {lines.map((line, i) => {
          if (line.startsWith("+")) {
            return (
              <div key={i} className="add">
                <span className="g">+</span>
                <span>{line.slice(1)}</span>
              </div>
            );
          }
          if (line.startsWith("-")) {
            return (
              <div key={i} className="del">
                <span className="g">−</span>
                <span>{line.slice(1)}</span>
              </div>
            );
          }
          if (line.startsWith("@@")) {
            return (
              <div key={i} className="hunk">
                <span className="g"> </span>
                <span>{line}</span>
              </div>
            );
          }
          return (
            <div key={i} className="ctx">
              <span className="g"> </span>
              <span>{line.startsWith(" ") ? line.slice(1) : line}</span>
            </div>
          );
        })}
        {totalMore > 0 && (
          <div className="more">
            … {totalMore} more {totalMore === 1 ? "line" : "lines"}
          </div>
        )}
      </div>
    </div>
  );
}

// End-of-turn changed files strip: clickable file chips (+N −M) that toggle an inline DiffBlock below.
export const ChangedFilesRow = memo(function ChangedFilesRow(props: { files: ChangedFile[]; onOpenPath?: (path: string) => void }) {
  const { files, onOpenPath } = props;
  const [openPath, setOpenPath] = useState<string | null>(null);
  if (!files.length) return null;
  const selected = openPath ? files.find((f) => f.path === openPath) : undefined;
  return (
    <div className="chat-r chat-changed-row">
      <div className="chat-changed">
        <div className="chat-changed-chips">
          {files.map((f) => {
            const active = openPath === f.path;
            return (
              <button
                key={f.path}
                type="button"
                className={"chat-file-chip" + (active ? " open" : "")}
                aria-expanded={active}
                title={f.path}
                onClick={() => setOpenPath(active ? null : f.path)}
              >
                <Icon name="edit" />
                <span className="chat-file-chip-name">{f.file}</span>
                {f.added > 0 && <span className="plus">+{f.added}</span>}
                {f.removed > 0 && <span className="minus">−{f.removed}</span>}
              </button>
            );
          })}
        </div>
        {selected && <DiffBlock diffs={selected.diffs} onOpenPath={onOpenPath} />}
      </div>
    </div>
  );
});

const ASYNC_BOILERPLATE = /^(?:Async agent launched\b|Workflow launched in background\b|Created the following subagent\b)/i;
const ENCRYPTED_CODEX = /^gAAAAA[A-Za-z0-9_-]{30,}={0,2}$/;

export function isAsyncLaunchOutput(output: string | undefined, isAsync?: boolean): boolean {
  if (!output) return false;
  const trimmed = output.trim();
  if (!trimmed) return false;
  if (ASYNC_BOILERPLATE.test(trimmed)) return true;
  if (!isAsync) return false;
  if (/\bagentId:\s*[A-Za-z0-9_-]+/.test(trimmed)) return true;
  if (/^\s*\{[\s\S]*?"(?:conversationId|task_name|agent_id)"\s*:/.test(trimmed)) return true;
  return false;
}

export function firstOutputLine(output: string | undefined, isAsync?: boolean): string | undefined {
  if (!output) return undefined;
  if (isAsyncLaunchOutput(output, isAsync)) return undefined;
  const line = output
    .split("\n")
    .map((l) => l.trim())
    .find(Boolean);
  if (!line) return undefined;
  return line.length > 160 ? line.slice(0, 159) + "…" : line;
}

function unquoteJsonString(s: string): string {
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return s;
}

export function agentPromptText(input: string): string {
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      for (const key of ["prompt", "Prompt", "message"]) {
        const val = (parsed as Record<string, unknown>)[key];
        if (typeof val === "string" && val.trim()) {
          const text = unquoteJsonString(val).trim();
          if (ENCRYPTED_CODEX.test(text)) return "";
          if (text) return text;
        }
      }
    }
  } catch {}
  return ENCRYPTED_CODEX.test(input.trim()) || /"(?:message|prompt)"\s*:\s*"gAAAAA[A-Za-z0-9_-]{30,}/.test(input) ? "" : input;
}

// Quiet Document helper-agent card (a.html:577-580), cross-linked with the session's live Job state when present.
export const AgentCard = memo(function AgentCard(props: { m: ToolMessage; job?: Job; now?: number }) {
  const { m, job } = props;
  const [open, setOpen] = useState(false);

  const title = m.summary.replace(/^Agent:\s*/, "").trim() || m.agent?.role || "Helper agent";
  const running = job?.status === "running";
  const failed = job?.status === "failed" || (!running && !!m.error);
  const stopped = job?.status === "stopped";

  const [tick, setTick] = useState(Date.now);
  useEffect(() => {
    if (!running || props.now !== undefined) return;
    setTick(Date.now());
    const t = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [running, props.now]);
  const now = props.now ?? tick;

  const durMs = running
    ? Math.max(1000, now - job.startedAt)
    : job?.endedAt && job.startedAt && job.endedAt > job.startedAt
      ? job.endedAt - job.startedAt
      : !m.agent?.async && m.doneAt && m.at && m.doneAt > m.at
        ? m.doneAt - m.at
        : undefined;

  const summary = !running ? (job?.summary || firstOutputLine(m.output, m.agent?.async)) : undefined;
  const statusText = running
    ? job.lastLine || "Working…"
    : failed
      ? [durMs !== undefined ? `Failed in ${formatDuration(durMs)}` : "Failed", summary].filter(Boolean).join(" · ")
      : stopped
        ? [durMs !== undefined ? `Stopped after ${formatDuration(durMs)}` : "Stopped", summary].filter(Boolean).join(" · ")
        : [durMs !== undefined ? `Done in ${formatDuration(durMs)}` : "Done", summary].filter(Boolean).join(" · ");

  const promptText = agentPromptText(m.input);
  const launchOnly = isAsyncLaunchOutput(m.output, m.agent?.async);
  const outputBody = job?.summary && (!m.output || launchOnly) ? job.summary : launchOnly && running ? undefined : m.output;

  return (
    <div className="chat-r chat-agent-row" data-id={m.id}>
      {running ? (
        <span className="chat-rail chat-node chat-doing-mark state-working" aria-hidden>
          <span className="state-dot" />
        </span>
      ) : failed ? (
        <span className="chat-rail chat-node error" aria-hidden>
          <Icon name="fail" />
        </span>
      ) : (
        <span className="chat-rail chat-node done" aria-hidden>
          <Icon name="check" />
        </span>
      )}
      <div className={"chat-agent-card" + (running ? " running" : failed ? " failed" : "")}>
        <button type="button" className="chat-agent-head" aria-expanded={open} onClick={() => setOpen(!open)}>
          <div className="chat-agent-info">
            <div className="chat-agent-title">{title}</div>
            <div className="chat-agent-status">
              <span className="chat-agent-status-text">{statusText}</span>
              {running && durMs !== undefined && <span className="chat-agent-dur">{formatDuration(durMs)}</span>}
            </div>
          </div>
          <Icon name="chev" className={"chat-chev small" + (open ? " open" : "")} />
        </button>
        {open && (
          <div className="chat-agent-body">
            {promptText && <pre>{promptText}</pre>}
            {outputBody && <pre className="chat-tool-output">{outputBody}</pre>}
          </div>
        )}
      </div>
      {m.at > 0 && <time className="chat-c3 chat-when">{clockTime(m.at)}</time>}
    </div>
  );
});

// Quiet Document turn footer: swatch + model · Worked 2m 14s · 12 steps (a.html:531).
export const TurnFooter = memo(function TurnFooter(props: { footer: TurnFooterInfo }) {
  const { footer } = props;
  const parts: string[] = [];
  if (footer.model) parts.push(footer.model);
  if (footer.durationMs !== undefined) parts.push(`Worked ${formatDuration(footer.durationMs)}`);
  if (footer.steps > 0) parts.push(`${footer.steps} ${footer.steps === 1 ? "step" : "steps"}`);
  if (!parts.length) return null;
  return (
    <div className="chat-r chat-foot-row">
      <div className="chat-foot">
        {footer.swatch && <span className={`chat-swatch ${footer.swatch}`} aria-hidden />}
        <span>{parts.join(" · ")}</span>
      </div>
    </div>
  );
});

const PILL_CLASS: Record<ModelSwatch, string> = {
  claude: "harness-claude",
  glm: "harness-glm",
  codex: "harness-codex",
  agy: "harness-antigravity",
  other: "",
};

// Model change divider between turns (a.html:584).
export const ModelChangeRow = memo(function ModelChangeRow(props: { change: ModelChange }) {
  const { change } = props;
  const pillClass = PILL_CLASS[change.swatch];
  return (
    <div className="chat-r chat-day">
      <div className="chat-model-change">
        <span className={"harness-pill" + (pillClass ? " " + pillClass : "")}>{change.to}</span>
        <span>answers from here</span>
        <span className="was">· {change.from} before</span>
      </div>
    </div>
  );
});
