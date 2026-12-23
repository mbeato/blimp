import { Fragment, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { BuildTarget, SpecPair, SpecRun } from "../../../src/specTypes";
import { ApiError, type Api } from "../lib/api";
import { diffLineClass } from "../lib/diffLine";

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

type Props = { api: Api; parent: string; destination: string; draft: string; canStart: boolean };

export function SpecPanel({ api, parent, destination, draft, canStart }: Props) {
  const [history, setHistory] = useState<SpecRun[]>();
  const [choices, setChoices] = useState<SpecPair[]>();
  const [pair, setPair] = useState("");
  const [brief, setBrief] = useState("");
  const [building, setBuilding] = useState(false);
  const [target, setTarget] = useState<BuildTarget>();
  const [files, setFiles] = useState("");
  const [notice, setNotice] = useState("");
  const paths = files.split("\n").map(path => path.trim()).filter(Boolean);
  const [selected, select] = useState<{ id: string; step: number }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [uncertain, setUncertain] = useState("");
  const dialog = useRef<HTMLDialogElement>(null);
  const latest = history?.[0];
  const running = latest?.state === "running";
  const run = history?.find(r => r.id === selected?.id);
  const result = selected && run?.results[selected.step];

  useEffect(() => {
    let closed = false;
    let timer: number;
    const read = async () => {
      try {
        const runs = await api.specs(parent);
        if (closed) return;
        setHistory(runs);
        if (uncertain) {
          setUncertain("");
          setError(runs.some(r => r.id === uncertain) ? "" : "No saved run found. Verify before starting again.");
        }
        if (runs[0]?.state !== "running") return;
      } catch {
        if (closed || (!running && !uncertain)) return;
      }
      timer = window.setTimeout(read, 600);
    };
    if (!busy) void read();
    return () => { closed = true; clearTimeout(timer); };
  }, [api, parent, busy, uncertain, running]);

  const lookup = useRef(0);
  async function open(build: boolean) {
    const request = ++lookup.current;
    setBuilding(build);
    setFiles("");
    setTarget(undefined);
    setNotice("");
    setError("");
    select(undefined);
    setBrief(draft);
    setChoices(undefined);
    dialog.current?.showModal();
    try {
      const data = build ? await api.buildChoices(parent) : { choices: await api.specChoices(parent) };
      if (request !== lookup.current) return;
      if ("target" in data) setTarget(data.target);
      setChoices(data.choices);
      setPair(data.choices[0]?.id ?? "");
    } catch (err) {
      if (request !== lookup.current) return;
      setNotice(err instanceof ApiError ? err.message : "Couldn’t check access. Reopen to try again.");
    }
  }

  async function submit(stop?: string) {
    if (busy) return;
    const id = stop ?? crypto.randomUUID();
    setBusy(true);
    setError("");
    try {
      const build = building && target ? { ...target, paths } : undefined;
      setHistory(await (stop ? api.stopSpec(parent, stop) : api.startSpec(parent, id, pair, brief, build)));
      dialog.current?.close();
    } catch (err) {
      if (!stop && err instanceof ApiError && [400, 409].includes(err.status)) {
        setNotice(err.message);
        return;
      }
      dialog.current?.close();
      setError("Delivery uncertain. Check progress before trying again.");
      if (!stop) setUncertain(id);
    } finally { setBusy(false); }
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

  if (!history) return null;
  return <div className="spec-progress">
    {latest && <>
      <span role="status">{status(latest)}</span>
      {latest.results.map((_, step) => <button type="button" key={step} onClick={() => inspect(latest.id, step)}>{stepName(latest, step)}</button>)}
      {running && <button type="button" disabled={busy} onClick={() => void submit(latest.id)}>Stop {latest.build ? "build" : "spec"}</button>}
      {history.length > 1 && !latest.results.length && <button type="button" onClick={() => inspect(history[1].id, 0)}>History</button>}
      {latest.reason && <span>{latest.reason}</span>}
    </>}
    {!running && canStart && draft.trim() && !uncertain && <>
      <button type="button" className="advice-apply" disabled={busy} onClick={() => void open(false)}>Draft &amp; review</button>
      <button type="button" className="advice-apply" disabled={busy} onClick={() => void open(true)}>Build &amp; review</button>
    </>}
    {error && <span role="alert">{error}</span>}
    {createPortal(<dialog className="spec-dialog" ref={dialog} aria-label={(run ? run.build : building) ? "Private build" : "Private spec"}>
      <div className="dialog-head"><h2>{run ? status(run) : building ? "Build & review" : "Draft & review a spec"}</h2></div>
      <p>Private · {destination} · This session only</p>
      {run ? <>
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
      </> : <>
        <label>{building ? "Task" : "Spec brief"}<textarea rows={building ? 2 : 4} maxLength={4000} value={brief} onChange={e => setBrief(e.target.value)} /></label>
        {building && target && <>
          <p>Base · {target.root} · {target.base.slice(0, 8)}</p>
          <label>Files to change<textarea rows={3} spellCheck={false} value={files} maxLength={3100}
            placeholder={"src/total.ts\n+src/total.test.ts"} onChange={e => { setFiles(e.target.value); setNotice(""); }} /></label>
          <p>Up to 12 paths, one per line. Prefix a new file with +. The builder gets the committed files. The reviewer gets the task and patch.</p>
        </>}
        {!choices ? !notice && <p>Checking eligibility…</p> : choices.length ?
          <div className="spec-pairs" role="radiogroup" aria-label="Model pair">
            <span>{building ? "Builder" : "Writer"} → independent reviewer</span>
            {choices.map(c => <label key={c.id}>
              <input type="radio" name="pair" checked={c.id === pair} onChange={() => setPair(c.id)} />
              {c.writer} → {c.reviewer}
            </label>)}
          </div> :
          <p>No eligible pair. This server needs two tested models with restricted access and weekly headroom. You can still send normally.</p>}
        <p>Up to 3 turns · {building ? "Build, review and one optional fix. Changes stay in a private copy. Blimp won’t run the code or merge it." :
          "Draft, review and one optional revision. Only the brief and step results are passed on. No files or chat history."}</p>
        {notice && <p role="alert">{notice}</p>}
      </>}
      {run && history.length > 1 && <details><summary>Run history</summary>
        {history.map(h => <div key={h.id}>{h.brief} · {status(h)}
          {h.results.map((_, step) => <button type="button" key={step} onClick={() => inspect(h.id, step)}>{stepName(h, step)}</button>)}
        </div>)}
      </details>}
      <div className="dialog-actions">
        <button type="button" disabled={busy} onClick={() => dialog.current?.close()}>{run ? "Close" : "Cancel"}</button>
        {!run && choices?.length ? <button type="button" className="primary" disabled={busy || !canStart || !brief.trim() || brief.length > 4000 || (building && !paths.length)}
          onClick={() => void submit()}>{building ? "Start build & review" : "Start draft & review"}</button> : null}
      </div>
    </dialog>, document.body)}
  </div>;
}
