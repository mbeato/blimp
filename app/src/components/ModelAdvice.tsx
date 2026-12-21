import { useContext, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError, type Session } from "../lib/api";
import type { ServerLink } from "../lib/connection";
import { describeAdvice, sessionWriter } from "../lib/modelAdvice";
import { MultiplayerContext } from "../lib/multiplayer";
import { checkFolder, folderOf } from "../lib/runOn";
import { Dialog, DialogClose } from "./Dialog";

const jobs = {
  plan: "Planning or writing", build: "Build from a spec", "build-critical": "Critical build",
  optimize: "Performance or memory", diagnose: "Diagnose a bug", review: "Code review",
  "review-critical": "Critical review",
};

export function ModelAdvice({ link, dir, session }: { link: ServerLink; dir: string; session?: Session }) {
  const multi = useContext(MultiplayerContext);
  const [open, setOpen] = useState(false);
  const [job, setJob] = useState("");
  const [author, setAuthor] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState("");
  const review = job.startsWith("review");
  const writer = !review ? "" : session ? sessionWriter(session.kind, session.model) : author;
  async function ask() {
    if (job === "unknown") return setResult("No evaluation for this job. Choose manually.");
    setBusy(true);
    setResult("");
    let checkingFolder = !multi;
    try {
      if (multi) setResult(await multi.modelAdvice(job, writer, session?.project));
      else {
        const api = await checkFolder(link, folderOf(link, dir));
        checkingFolder = false;
        const answer = await api.modelAdvice(job, writer);
        if (link.api !== api) throw new Error();
        setResult(await describeAdvice(answer, job));
      }
    } catch (e) {
      setResult(checkingFolder ? "Can’t confirm access to this folder. Check the connection and folder permissions." :
        e instanceof ApiError && e.status === 404 ? "Suggestions unavailable here. Choose manually." :
        multi ? "Check access to this channel, machine and account." : "Can’t reach this machine. Reconnect and try again.");
    } finally { setBusy(false); }
  }
  const fields = <div className="advice-fields">
    <select aria-label="Job type" disabled={busy} value={job} onChange={e => { setJob(e.target.value); setResult(""); }}>
      <option value="">Choose a job…</option>
      <option value="unknown">Other or unsure</option>
      {Object.entries(jobs).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
    </select>
    {review && (session ? <span>Excluding the current model</span> :
      <select aria-label="Writer" disabled={busy} value={author} onChange={e => { setAuthor(e.target.value); setResult(""); }}>
        <option value="">Who wrote it?</option>
        <option value="human">A person</option>
        {["Codex", "Fable", "Opus", "Sonnet", "Haiku", "Antigravity"].map(n => <option key={n} value={n.toLowerCase()}>{n}</option>)}
      </select>)}
    <button type="button" className="primary" disabled={busy || !job || (review && !writer)} onClick={ask}>
      {busy ? "Checking…" : "Get suggestion"}
    </button>
    <span role="status">{result || "Only you can see this. Your selection stays the same."}</span>
  </div>;
  if (session) return <details className="model-menu-note" onKeyDown={e => e.stopPropagation()}>
    <summary>Suggest a model</summary>{fields}
  </details>;
  return <>
    <button type="button" className="link-button advice-trigger" aria-label="Suggest a model" title="Suggest a model"
      onClick={() => { setOpen(true); setResult(""); }}>Suggest</button>
    {open && createPortal(<Dialog ariaLabel="Suggest a model" onClose={() => setOpen(false)}>
      <div className="dialog-head"><h2>Suggest a model</h2>
        <DialogClose label="Close suggestion" onClose={() => setOpen(false)} /></div>
      {fields}
    </Dialog>, document.body)}
  </>;
}
