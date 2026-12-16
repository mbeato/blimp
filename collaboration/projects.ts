import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { HttpError } from "./store";

const digest = (ticket: string) => createHash("sha256").update(ticket).digest("hex");

// Only the current turn can publish. Replacing its ticket also fences out a
// disconnected publisher when the developer explicitly starts another turn.
export function reserveProject(db: Database, thread: string, device: string, version: number, prompt: number, request: unknown) {
  if (typeof request !== "string" || !/^[a-f0-9-]{36}$/.test(request)) throw new HttpError(400, "Missing project request");
  if (!db.run("insert or ignore into project_requests values (?,?,?)", [request, thread, prompt]).changes)
    throw new HttpError(409, "Already submitted. Check project history.");
  const ticket = randomBytes(32).toString("hex");
  db.run("insert or replace into project_runs values (?,?,?,?,?,'starting',0,?)",
    [thread, digest(ticket), device, version, prompt, Date.now()]);
  return ticket;
}

export function projectEvent(db: Database, ticket: string, body: Record<string, unknown>,
  notify: (workspace: string, person: string) => void) {
  const run = db.query(`select r.*,t.owner,t.workspace from project_runs r join threads t on t.id=r.thread
    join devices d on d.id=r.device and d.user_id=t.owner and d.revoked_at is null
    join participants p on p.thread=t.id and p.person=t.owner and p.inherited=1
    where r.digest=? and t.version=r.version`).get(digest(ticket)) as {
      thread: string; workspace: string; owner: string; prompt: number; state: string; delivered: number; updated: number;
    } | null;
  if (!run || body.owner !== run.owner || body.workspace !== run.workspace) throw new HttpError(403, "Project access changed");
  const { state, index, text } = body;
  if (text !== undefined && state !== "running") throw new HttpError(400, "Invalid delivery");
  if (state === "claim") {
    // No replay of a paid action, even on a lost acknowledgement.
    if (run.state !== "starting" || Date.now() - run.updated > 30000) throw new HttpError(409, "Expired launch");
  } else if (state === "heartbeat") {
    if (run.state !== "running") throw new HttpError(409, "Project ended");
  } else {
    if (typeof index !== "number" || !Number.isSafeInteger(index) || index < 1)
      throw new HttpError(400, "Invalid delivery");
    if (index <= run.delivered) return { ok: true };
    if (run.state !== "running" || index !== run.delivered + 1) throw new HttpError(409, "Out of order");
    if (state !== "running" && state !== "done" && state !== "unavailable")
      throw new HttpError(400, "Invalid activity");
    if (text !== undefined && (typeof text !== "string" || !text.trim())) throw new HttpError(400, "Invalid reply");
  }
  db.transaction(() => {
    if (typeof text === "string" && state === "running")
      db.run(`insert into thread_messages select ?,coalesce(max(seq),0)+1,?,'project-reply',?,'[]',?
        from thread_messages where thread=?`, [run.thread, run.owner, text, Date.now(), run.thread]);
    db.run("update project_runs set state=?,delivered=?,updated=? where thread=?",
      [state === "claim" || state === "heartbeat" ? "running" : state,
        state === "claim" || state === "heartbeat" ? run.delivered : index as number, Date.now(), run.thread]);
  }).immediate();
  if (state !== "heartbeat" || Date.now() - run.updated > 12000) {
    for (const p of db.query("select person from participants where thread=?").all(run.thread) as {person:string}[])
      notify(run.workspace, p.person);
  }
  return { ok: true, thread: run.thread, first: run.prompt === 1 };
}
