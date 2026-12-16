// Dev only. A publisher can append one addressed turn to one thread. It never
// receives the developer's collaboration login or accepts a destination URL.
import { join } from "node:path";
import { existsSync, statSync } from "node:fs";
import { redact } from "./activity";
import { rememberConversation } from "./antigravity";
import { codexAuthFile, codexConversations } from "./codex";
import { readNewLines } from "./handoff";
import { assistantMessageText, userMessageText } from "./codexchat";
import { HttpError } from "./files";
import { readJsonObject, writeJsonAtomic } from "./jsonstore";
import { cleanText } from "./prompt";
import { blimpDir, type Session } from "./sessions";
import { findSession, release, typed, typist } from "./typing";
import { isUpload, MAX_FILES } from "./uploads";

export function projectIdentity() {
  const { BLIMP_PROJECT_OWNER: owner, BLIMP_PROJECT_WORKSPACE: workspace } = process.env;
  if (process.env.BLIMP_PROJECT_PORT && owner && workspace) return { owner, workspace };
}

type Binding = { owner: string; workspace: string; name: string; created: number; pid: number; thread: string; conversation?: string };
type Run = { ticket: string; marker: string; offset: number; started?: boolean; index: number; file?: string };
type Project = Binding & { run?: Run };
const projects = new Map<string, Project>();
const file = () => join(blimpDir(), "channel-projects.json");
const save = () => writeJsonAtomic(file(), Object.fromEntries(projects));
const matches = (s: Session | undefined, p: Binding) => s?.kind === "codex" && s.name === p.name &&
  s.pid === p.pid && s.created === p.created && (!p.conversation || !s.sessionId || p.conversation === s.sessionId);

export function linkedSessions(sessions: Session[]) {
  for (const s of sessions) {
    const p = projects.get(s.name);
    if (p && matches(s, p)) Object.assign(s, { project: p.thread });
  }
  return sessions;
}

export function resumeProjects() {
  const identity = projectIdentity();
  if (!identity) return;
  for (const p of Object.values(readJsonObject(file())) as Project[]) {
    if (p.owner !== identity.owner || p.workspace !== identity.workspace) continue;
    projects.set(p.name, p);
    if (p.run) void publish(p, p.run);
  }
}

async function post(ticket: string, body: object) {
  const port = Number(process.env.BLIMP_PROJECT_PORT);
  if (!port || !projectIdentity()) throw new HttpError(403, "Project delivery unavailable");
  return fetch("http://127.0.0.1:" + port + "/project-events", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4000),
    headers: { Authorization: "Bearer " + ticket, "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, ...projectIdentity() }),
  });
}

export async function claimProject(ticket: unknown, offset = 0) {
  if (typeof ticket !== "string" || !/^[a-f0-9]{64}$/.test(ticket)) throw new HttpError(400, "Invalid project ticket");
  if (!existsSync(codexAuthFile())) throw new HttpError(403, "Sign in to Codex first.");
  const res = await post(ticket, { state: "claim" });
  if (!res.ok) throw new HttpError(409, "Check project access and history before sending again.");
  const { thread, first } = await res.json() as {thread: string; first: boolean};
  return { thread, first, run: { ticket, marker: "[blimp-turn:" + crypto.randomUUID() + "]", offset, index: 0 } };
}

export function bindProject(s: Session, thread: string, run: Run) {
  const p: Project = { ...projectIdentity()!, name: s.name, created: s.created, pid: s.pid, thread, run,
    conversation: run.file ? s.sessionId : undefined };
  projects.set(s.name, p);
  save();
  void publish(p, run);
}

export async function projectInput(body: Record<string, unknown>) {
  const { name, created, pid, prompt, files = [] } = body;
  if (typeof name !== "string" || typeof prompt !== "string" || prompt.length > 100000 ||
      !Array.isArray(files) || files.length > MAX_FILES || !files.every(isUpload))
    throw new HttpError(400, "Invalid project input");
  const s = await findSession(name);
  if (!s || s.kind !== "codex" || s.pid !== pid || s.created !== created || !s.transcript || !s.sessionId)
    throw new HttpError(409, "Project unavailable");
  const { thread, first, run } = await claimProject(body.ticket, statSync(s.transcript).size);
  const previous = projects.get(name);
  if (first || !previous || previous.thread !== thread || !matches(s, previous))
    throw new HttpError(409, "Project changed");
  const t = typist(name);
  try {
    await typed(t, run.marker, async () => {
      const current = await findSession(name);
      if (!matches(current, previous) || current?.sessionId !== s.sessionId || current?.state === "waiting")
        throw new HttpError(409, "Check the project before sending.");
      const text = [...files, cleanText(prompt), run.marker].join(" ");
      return ["\x1b[200~" + text + "\x1b[201~\r"];
    });
    bindProject(s, thread, { ...run, file: s.transcript });
  } finally { await release(t); }
}

// The marker is a random correlation ID, never a publishing credential.
// Never infer a turn from its wording, timestamps, directory or latest reply.
export function scanProject(file: string, run: Run) {
  const { lines, offset } = readNewLines(file, run.offset);
  if (offset < run.offset) throw new Error("Project transcript replaced");
  const replies: string[] = [];
  let done = false;
  for (const line of lines) {
    let record;
    try { record = JSON.parse(line); } catch { if (run.started) throw new Error("Incomplete turn"); else continue; }
    const p = record?.payload;
    if (record.type === "event_msg" && p?.type === "item_completed" && p.item?.type === "UserMessage") {
      if (run.started) done = true;
      else if (userMessageText(p.item.content).endsWith(run.marker)) run.started = true;
    } else if (run.started && record.type === "event_msg" &&
        ["task_started","task_complete","turn_aborted","turn_cancelled"].includes(p?.type)) done = true;
    else if (run.started && record.type === "response_item" && p?.type === "message") {
      if (p.role === "user" && !userMessageText(p.content).endsWith(run.marker)) done = true;
      if (p.role === "assistant" && (!p.phase || p.phase === "commentary" || p.phase === "final_answer")) {
        const text = redact(assistantMessageText(p.content).replaceAll(run.marker, ""));
        if (text.trim()) replies.push(text);
      }
    }
    if (done) break;
  }
  run.offset = offset;
  return { replies, done };
}

async function publish(p: Project, run: Run) {
  let last = Date.now();
  const deadline = last + 120000;
  let delivered = run.index;
  // Checkpoint the scan only after the service acknowledges the whole batch.
  // A crash replays the same delivery numbers, never the launch or keystrokes.
  async function deliver(state: string, text?: string) {
    const index = state === "heartbeat" ? undefined : ++delivered;
    for (let i = 0; i < 24 && projects.get(p.name) === p; i++) {
      const res = await post(run.ticket, { index, state, text }).catch(() => undefined);
      if (res?.ok) { last = Date.now(); return true; }
      if (res && res.status < 500) return false;
      await Bun.sleep(Math.min(5000, 250 * 2 ** i));
    }
    return false;
  }
  try {
    while (projects.get(p.name) === p) {
      const s = await findSession(p.name);
      if (!s || !matches(s, p)) {
        await deliver("unavailable");
        break;
      }
      // The ordinary session list can guess a different rollout when two
      // instances start in one folder. Pin only the one with our user item.
      const candidates = run.file ? [{ id: p.conversation!, rolloutPath: run.file }] :
        codexConversations(s.dir, undefined, 10).filter(c => !c.createdAt || c.createdAt >= s.created * 1000 - 5000);
      for (const c of candidates) {
        if (!c.rolloutPath) continue;
        const next = { ...run };
        const { replies, done } = scanProject(c.rolloutPath, next);
        if (!next.started) continue;
        if (!p.conversation) rememberConversation(s.name, c.id, []);
        p.conversation = c.id;
        next.file = c.rolloutPath;
        for (const text of replies) if (!await deliver("running", text)) return;
        if (done) { await deliver("done"); return; }
        if (next.offset !== run.offset) {
          Object.assign(run, next, { index: delivered });
          save();
        }
        break;
      }
      if (!run.started && Date.now() > deadline) { await deliver("unavailable"); return; }
      if (Date.now() - last > 4000 && !await deliver("heartbeat")) return;
      await Bun.sleep(450);
    }
  } catch {
    await deliver("unavailable");
  } finally {
    delete p.run;
    save();
  }
}
