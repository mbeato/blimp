import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { Build, BuildTarget, SpecPair, SpecRun } from "../../../src/specTypes";
import { ApiError, type Api } from "../lib/api";
import { diffLineClass } from "../lib/diffLine";
import { indexReviewFiles, reviewIntent, reviewPaths } from "../lib/reviewSuggestion";
import { Icon } from "./ChatIcons";

function stepName(run: SpecRun, step: number) {
  if (run.results[step].decision === "pause") return "Question";
  return (run.build ? ["Patch", "Review", "Fix"] : ["Draft", "Review", "Revision"])[step];
}

function status(run: SpecRun) {
  if (run.state === "running") return (run.build ? ["Building", "Reviewing", "Fixing"] : ["Drafting", "Reviewing", "Revising"])[run.results.length] + "…";
  if (run.state === "accepted") return run.build ? "Patch accepted" : "Draft accepted";
  if (run.state === "revised") return (run.build ? "Fix ready" : "Revised") + " · not rechecked";
  return run.state === "paused" ? "Needs you" : "Stopped";
}

type Props = {
  api: Api;
  parent: string;
  destination: string;
  draft: string;
  canStart: boolean;
  onPosting: (posting: boolean) => void;
  onStarted: (brief: string) => void;
  children: ReactNode;
};

type Offer = { pair: SpecPair; repo?: { target: BuildTarget; files: ReturnType<typeof indexReviewFiles> } };

function ReviewSuggestion({ api, parent, draft, destination, intent, start, children }:
  Pick<Props, "api" | "parent" | "draft" | "destination" | "children"> & {
    intent: "draft" | "build"; start: (pair: string, build?: Build) => void;
  }) {
  const [offer, setOffer] = useState<Offer | null>();
  const [dismissed, dismiss] = useState(false);
  // Look up the first eligible pair once per intent. The draft stays in
  // the renderer and edits immediately replace the proposed file selection.
  useEffect(() => {
    let closed = false;
    async function lookup(): Promise<Offer | null> {
      if (intent === "draft") {
        const [pair] = await api.specChoices(parent);
        return pair ? { pair } : null;
      }
      const { choices: [pair], target } = await api.buildChoices(parent);
      if (closed || !pair) return null;
      const { files, truncated } = await api.fsFiles(target.root);
      return truncated ? null : { pair, repo: { target, files: indexReviewFiles(files) } };
    }
    setOffer(undefined);
    const timer = window.setTimeout(() => {
      void lookup().catch(() => null).then(choice => { if (!closed) setOffer(choice); });
    }, 450);
    return () => { closed = true; window.clearTimeout(timer); };
  }, [api, parent, intent]);

  const paths = useMemo(() => offer?.repo && reviewPaths(draft, offer.repo.files), [draft, offer]);
  if (dismissed || offer === undefined) return null;
  if (!offer || (offer.repo && !paths)) return children;
  const { pair, repo } = offer;
  const build = repo && paths ? { ...repo.target, paths } : undefined;
  return <div className="spec-suggestion" role="status">
    <button type="button" className="advice-apply" onClick={() => start(pair.id, build)}
      title={build ? "Build in a private copy. Nothing is applied to your checkout." : "Send just this brief. No files or chat history."}>
      Run with review
    </button>
    <span title={destination}>{pair.writer} {build ? "builds" : "drafts"} · {pair.reviewer} reviews · Up to 3 turns
      {build && <span className="spec-files" title={build.root + " · " + build.base.slice(0, 8)}>
        Private copy of last commit · {build.paths.join(", ")}
      </span>}
    </span>
    <button type="button" className="advice-dismiss" aria-label="Dismiss review suggestion"
      onMouseDown={e => e.preventDefault()} onClick={() => dismiss(true)}>
      <Icon name="close" />
    </button>
  </div>;
}

export function SpecPanel({ api, parent, destination, draft, canStart, onPosting, onStarted, children }: Props) {
  const [history, setHistory] = useState<SpecRun[] | null>();
  const [notice, setNotice] = useState("");
  const [selected, select] = useState<{ id: string; step: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState<{ id: string; brief: string }>();
  const dialog = useRef<HTMLDialogElement>(null);
  const latest = history?.[0];
  const running = latest?.state === "running";
  const run = history?.find(r => r.id === selected?.id);
  const result = selected && run?.results[selected.step];

  useEffect(() => { setError(""); }, [draft]);

  useEffect(() => {
    let closed = false;
    let timer: number;
    const read = async () => {
      try {
        const runs = await api.specs(parent);
        if (closed) return;
        setHistory(runs);
        if (uncertain) {
          const saved = runs.some(r => r.id === uncertain.id);
          if (saved) onStarted(uncertain.brief);
          setUncertain(undefined);
          setError(saved ? "" : "No saved run found. Verify before starting again.");
        }
        if (runs[0]?.state !== "running") return;
      } catch {
        if (closed) return;
        if (!running && !uncertain) {
          setHistory(current => current ?? null);
          return;
        }
      }
      timer = window.setTimeout(read, 600);
    };
    if (!busy) void read();
    return () => { closed = true; clearTimeout(timer); };
  }, [api, parent, busy, uncertain, running, onStarted]);

  async function submit(pair?: string, build?: Build) {
    if (busy || uncertain || (pair ? !canStart || running : !running)) return;
    const id = pair ? crypto.randomUUID() : latest!.id;
    setBusy(true);
    if (pair) onPosting(true);
    setError("");
    try {
      const runs = await (pair ? api.startSpec(parent, id, pair, draft, build) : api.stopSpec(parent, id));
      setHistory(runs);
      if (pair) onStarted(draft);
    } catch (err) {
      if (err instanceof ApiError && [400, 409].includes(err.status)) {
        setError(build && err.status === 400 ? "This selection can’t be built from the last commit. You can still send normally." : err.message);
        return;
      }
      setError("Delivery uncertain. Check progress before trying again.");
      if (pair) setUncertain({ id, brief: draft });
    } finally {
      if (pair) onPosting(false);
      setBusy(false);
    }
  }

  function inspect(id: string, step: number) {
    setNotice("");
    select({ id, step });
    dialog.current?.showModal();
  }

  async function copyPatch(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setNotice("Patch copied");
    } catch { setNotice("Couldn’t copy. Select the patch below."); }
  }

  const intent = history && !running && !busy && !uncertain && canStart && reviewIntent(draft);
  const showLatest = latest && (running || !draft.trim());
  return <div className="chat-notice-row spec-panel">
    {(showLatest || busy || error) && <div className="spec-progress">
      {showLatest && <>
        <span role="status">{status(latest)}</span>
        {latest.results.map((_, step) => <button type="button" key={step} onClick={() => inspect(latest.id, step)}>{stepName(latest, step)}</button>)}
        {running && <button type="button" disabled={busy} onClick={() => void submit()}>Stop {latest.build ? "build" : "spec"}</button>}
        {history.length > 1 && !latest.results.length && <button type="button" onClick={() => inspect(history[1].id, 0)}>History</button>}
        {latest.reason && <span>{latest.reason}</span>}
      </>}
      {busy && !running && <span role="status">Starting review…</span>}
      {error && <span role="alert">{error}</span>}
    </div>}
    {intent ? <ReviewSuggestion key={intent} {...{ api, parent, draft, destination, intent }} start={submit}>
      {children}
    </ReviewSuggestion> : history !== undefined && children}
    {history && createPortal(<dialog className="spec-dialog" ref={dialog} aria-label={run?.build ? "Private build" : "Private spec"}>
      {run && <>
        <div className="dialog-head"><h2>{status(run)}</h2></div>
        <p>Private · {destination} · This session only</p>
        <p>{run.brief}</p>
        {run.writer && <p>{run.build ? "Builder" : "Writer"} · {run.writer} &nbsp; Reviewer · {run.reviewer}</p>}
        {run.build && <p>Base · {run.build.root} · {run.build.base.slice(0, 8)}</p>}
        {result && <><h3>{stepName(run, selected!.step)}</h3>
          {run.build && ["draft", "revised"].includes(result.decision) ? <>
            <div className="chat-code">
              <div className="chat-code-head" data-lang="diff">
                {notice && <span role="status">{notice}</span>}
                <button type="button" className="advice-apply" onClick={() => void copyPatch(result.text)}>Copy patch</button>
              </div>
              <pre>{result.text.split("\n").map((line, i) =>
                <Fragment key={i}>{i > 0 && "\n"}<span className={diffLineClass(line)}>{line}</span></Fragment>)}</pre>
            </div>
            {result.worktree && <p>Files for this patch · <code>{result.worktree}</code></p>}
          </> : <pre>{result.text}</pre>}
          {result.unresolved && <p>Unresolved · {result.unresolved}</p>}</>}
        {run.reason && <p>{run.reason}</p>}
      </>}
      {run && history.length > 1 && <details><summary>Run history</summary>
        {history.map(h => <div key={h.id}>{h.brief} · {status(h)}
          {h.results.map((_, step) => <button type="button" key={step} onClick={() => inspect(h.id, step)}>{stepName(h, step)}</button>)}
        </div>)}
      </details>}
      <div className="dialog-actions">
        <button type="button" onClick={() => dialog.current?.close()}>Close</button>
      </div>
    </dialog>, document.body)}
  </div>;
}
