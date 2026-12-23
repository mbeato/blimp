import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { SpecPair, SpecRun } from "../../../src/specTypes";
import type { Api } from "../lib/api";

const steps = ["Draft", "Review", "Revision"];
function status(run: SpecRun) {
  if (run.state === "running") return ["Drafting", "Reviewing", "Revising"][run.results.length] + "…";
  return { accepted: "Draft accepted", revised: "Revised · not rechecked", paused: "Needs you", stopped: "Stopped" }[run.state];
}

type Props = { api: Api; parent: string; destination: string; draft: string; canStart: boolean };

export function SpecPanel({ api, parent, destination, draft, canStart }: Props) {
  const [history, setHistory] = useState<SpecRun[]>();
  const [choices, setChoices] = useState<SpecPair[]>();
  const [pair, setPair] = useState("");
  const [brief, setBrief] = useState("");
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
        if (uncertain && runs.some(r => r.id === uncertain)) {
          setUncertain("");
          setError("");
        }
        if (runs[0]?.state !== "running") return;
      } catch {
        if (closed || !running) return;
      }
      timer = window.setTimeout(read, 600);
    };
    if (!busy) void read();
    return () => { closed = true; clearTimeout(timer); };
  }, [api, parent, busy, uncertain, running]);

  const lookup = useRef(0);
  function open() {
    const request = ++lookup.current;
    setError("");
    select(undefined);
    setBrief(draft);
    setChoices(undefined);
    dialog.current?.showModal();
    void api.specChoices(parent).catch(() => []).then(options => {
      if (request !== lookup.current) return;
      setChoices(options);
      setPair(options[0]?.id ?? "");
    });
  }

  async function submit(stop?: string) {
    if (busy) return;
    const id = stop ?? crypto.randomUUID();
    setBusy(true);
    setError("");
    dialog.current?.close();
    try {
      setHistory(await (stop ? api.stopSpec(parent, stop) : api.startSpec(parent, id, pair, brief)));
    } catch {
      setError("Delivery uncertain. Check progress before trying again.");
      if (!stop) setUncertain(id);
    } finally { setBusy(false); }
  }

  function inspect(id: string, step: number) {
    select({ id, step });
    dialog.current?.showModal();
  }

  if (!history) return null;
  return <div className="spec-progress">
    {latest && <>
      <span role="status">{status(latest)}</span>
      {latest.results.map((r, step) => <button type="button" key={step} onClick={() => inspect(latest.id, step)}>{r.decision === "pause" ? "Question" : steps[step]}</button>)}
      {running && <button type="button" disabled={busy} onClick={() => void submit(latest.id)}>Stop spec</button>}
      {history.length > 1 && !latest.results.length && <button type="button" onClick={() => inspect(history[1].id, 0)}>History</button>}
      {latest.reason && <span>{latest.reason}</span>}
    </>}
    {!running && canStart && <button type="button" className="advice-apply" disabled={busy} onClick={open}>Draft &amp; review</button>}
    {error && <span role="alert">{error}</span>}
    {createPortal(<dialog className="spec-dialog" ref={dialog} aria-label="Private spec">
      <div className="dialog-head"><h2>{run ? status(run) : "Draft & review a spec"}</h2></div>
      <p>Private · {destination} · This session only</p>
      {run ? <>
        <p>{run.brief}</p>
        {run.writer && <p>Writer · {run.writer} &nbsp; Reviewer · {run.reviewer}</p>}
        {result && <><h3>{result.decision === "pause" ? "Question" : steps[selected!.step]}</h3>
          <pre>{result.text}</pre>
          {result.unresolved && <p>Unresolved · {result.unresolved}</p>}</>}
        {run.reason && <p>{run.reason}</p>}
      </> : <>
        <label>Spec brief<textarea rows={4} maxLength={4000} value={brief} onChange={e => setBrief(e.target.value)} /></label>
        {!choices ? <p>Checking eligibility…</p> : choices.length ?
          <label>Writer → independent reviewer<select value={pair} onChange={e => setPair(e.target.value)}>
            {choices.map(c => <option value={c.id} key={c.id}>{c.writer} → {c.reviewer}</option>)}
          </select></label> :
          <p>No eligible pair. This server needs two independent models with document-only access and weekly headroom. You can still send normally.</p>}
        <p>Up to 3 turns · Draft, review and one optional revision. Only the brief and step results are passed on. No files or chat history.</p>
      </>}
      {history.length > 1 && <details><summary>Spec history</summary>
        {history.map(h => <div key={h.id}>{h.brief} · {status(h)}
          {h.results.map((_, step) => <button type="button" key={step} onClick={() => select({id:h.id, step})}>{steps[step]}</button>)}
        </div>)}
      </details>}
      <div className="dialog-actions">
        <button type="button" onClick={() => dialog.current?.close()}>{run ? "Close" : "Cancel"}</button>
        {!run && choices?.length ? <button type="button" className="primary" disabled={busy || !canStart || !brief.trim() || brief.length > 4000}
          onClick={() => void submit()}>Start draft &amp; review</button> : null}
      </div>
    </dialog>, document.body)}
  </div>;
}
