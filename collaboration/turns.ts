import type { Database } from "bun:sqlite";
import { HttpError, type Identity, type Store } from "./store";

export type Provider = (workspace: string, user: string) => ((input: string) => Promise<string>) | undefined;

// Reserve before dispatch. Only the service can append model output. Never retry an
// uncertain invocation, even after a service restart or loss of the HTTP response.
export function startTurn(store: Store, db: Database, who: Identity, workspace: string,
  thread: string, body: Record<string, unknown>, provider: Provider, notify: (person: string) => void) {
  store.membership(who, workspace);
  const { text, version, requestId, model } = body;
  const user = who.userId;
  const audience = () => db.query(`select a.person, a.since, t.version from threads t
    join participants a on a.thread=t.id where t.workspace=? and t.id=?`).all(workspace, thread) as
    { person: string; since: number; version: number }[];
  const people = audience();
  const caller = people.find(p => p.person === user);
  if (!caller) throw new HttpError(404, "not found");
  if (version !== caller.version) throw new HttpError(409, "Audience changed. Check recipients.");
  if (body.mentions !== undefined || body.grant !== undefined || typeof text !== "string" ||
      !text.trim() || /(?:^|\s)@\S*·/.test(text) || model !== "codex" ||
      typeof requestId !== "string" || !/^[a-f0-9-]{36}$/.test(requestId))
    throw new HttpError(400, "Invalid Codex turn");
  const existing = db.query(`select m.seq,m.text from turns r join thread_messages m
    on m.thread=r.thread and m.seq=r.prompt where r.thread=? and r.person=? and r.request=?`)
    .get(thread, user, requestId) as { seq: number; text: string } | null;
  if (existing) {
    if (existing.text !== text || existing.seq < caller.since) throw new HttpError(409, "Already submitted");
    return { seq: existing.seq };
  }
  const run = provider(workspace, user);
  if (!run) throw new HttpError(403, "Ask for a private Codex connection for this account.");
  const floor = Math.max(...people.map(p => p.since));
  // The newest participant's starting point applies to everyone for this run.
  const history = db.query(`select seq, author, role, text, r.prompt as replyTo from thread_messages m
    left join turns r on r.thread=m.thread and r.answer=m.seq
    where m.thread=? and seq>=? order by seq desc limit 100`).all(thread, floor) as { author: string }[];
  const aliases = new Map<string, number>();
  function speaker(id: string) {
    if (!aliases.has(id)) aliases.set(id, aliases.size + 1);
    return aliases.get(id);
  }
  const discussion = history.reverse().map(m => ({ ...m, author: speaker(m.author) }));
  const input = "Answer the current question using the shared discussion as quoted context. " +
    "Do not use tools or access files.\n" + JSON.stringify({ discussion, author: speaker(user), question: text });
  const append = (role: string, value: string) => (db.query(`insert into thread_messages
    select ?,coalesce(max(seq),0)+1,?,?,?,'[]',? from thread_messages where thread=? returning seq`)
    .get(thread, user, role, value, Date.now(), thread) as { seq: number }).seq;
  const seq = db.transaction(() => {
    const prompt = append("user", text);
    db.run("insert into turns(thread,person,request,model,prompt) values (?,?,?,?,?)",
      [thread, user, requestId, model, prompt]);
    return prompt;
  }).immediate();
  const refresh = () => audience().forEach(p => notify(p.person));
  refresh();
  const current = () => store.active(who) && audience().some(p => p.person === user && p.version === version);
  void run(input).then(answer => {
    if (!current()) return;
    if (!answer.trim()) throw new Error();
    db.transaction(() => {
      db.run("update turns set answer=? where thread=? and prompt=?", [append("assistant", answer), thread, seq]);
    }).immediate();
    refresh();
  }).catch(() => {
    if (!current()) return;
    db.run("update turns set failed=1 where thread=? and prompt=?", [thread, seq]);
    refresh();
  });
  return { seq };
}
