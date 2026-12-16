import { redact } from "../src/activity";
import { reserveProject } from "./projects";
import type { Database } from "bun:sqlite";
import { HttpError, type Identity, type Store } from "./store";

type Thread = { id: string; channel: string; owner: string; legacy: number; created: number; version: number };
type Body = Record<string, unknown>;

export function installThreads(db: Database) {
  // Rebuild the old table without cascading deletion of a creator's conversations.
  // Only the first upgrade copies the workspace-wide channel roster.
  db.run("pragma foreign_keys = OFF");
  try {
    db.transaction(() => {
      if (db.query("select 1 from sqlite_master where name='channel_members'").get()) return;
      db.run(`
        create table if not exists threads (
          id text primary key, workspace text, channel text, owner text, version integer
        );
        create table if not exists audience (
          thread text not null references threads(id) on delete cascade,
          workspace text not null, person text not null, since integer not null, seen integer not null,
          primary key(thread, person),
          foreign key(workspace, person) references memberships(workspace_id, user_id) on delete cascade
        );
        create table if not exists thread_messages (
          thread text not null references threads(id) on delete cascade, seq integer not null,
          author text not null, role text not null, text text not null, mentions text not null, at integer not null,
          primary key(thread, seq)
        );
        create table if not exists turns (
          thread text not null references threads(id) on delete cascade, person text not null,
          request text not null, model text not null, prompt integer not null, answer integer,
          failed integer not null default 0,
          primary key(thread, person, request), unique(thread, prompt), unique(thread, answer)
        );
        drop trigger if exists audience_changed;
        create table sessions_v7 (
          id text primary key, workspace text not null, channel text not null references channels(id),
          owner text not null, version integer not null, legacy integer not null, created integer not null
        );
        insert into sessions_v7 select id, workspace, channel, owner, version, 1,
          0 from threads;
        drop table threads;
        alter table sessions_v7 rename to threads;
        create table channel_members (
          channel text not null references channels(id), workspace text not null, person text not null,
          primary key(channel, person),
          foreign key(workspace, person) references memberships(workspace_id, user_id) on delete cascade
        );
        insert into channel_members select c.id, c.workspace_id, m.user_id from channels c
          join memberships m on m.workspace_id=c.workspace_id;
        create table thread_reads (
          thread text not null references threads(id), workspace text not null, person text not null, seen integer not null,
          primary key(thread, person),
          foreign key(workspace, person) references memberships(workspace_id, user_id) on delete cascade
        );
        insert into thread_reads select thread, workspace, person, seen from audience;
        alter table audience drop column seen;
        create view participants as
          select thread, person, min(since) since, max(direct) direct, max(inherited) inherited from (
            select thread, person, since, 1 as direct, 0 as inherited from audience
            union all
            select t.id, c.person, 1, 0, 1 from threads t join channel_members c on c.channel=t.channel
              where t.legacy=0
          ) group by thread, person;
        create trigger channel_join after insert on channel_members begin
          update threads set version=version+1 where channel=new.channel and legacy=0;
        end;
        create trigger channel_leave after delete on channel_members begin
          update threads set version=version+1 where channel=old.channel and legacy=0;
          delete from reads where channel_id=old.channel and user_id=old.person;
        end;
        create trigger direct_join after insert on audience begin
          update threads set version=version+1 where id=new.thread;
        end;
        create trigger direct_leave after delete on audience begin
          update threads set version=version+1 where id=old.thread;
        end;
      `);
      if (db.query("pragma foreign_key_check").get()) throw new Error("Invalid collaboration data");
    }).immediate();
  } finally { db.run("pragma foreign_keys = ON"); }
  db.run(`create table if not exists channel_projects (
    thread text primary key references threads(id) on delete cascade,
    model text not null
  );
  create table if not exists project_requests (
    request text primary key, thread text not null references channel_projects(thread) on delete cascade,
    prompt integer not null, unique(thread,prompt)
  );
  create table if not exists project_runs (
    thread text primary key references channel_projects(thread) on delete cascade,
    digest text unique not null, device text not null, version integer not null, prompt integer not null,
    state text not null, delivered integer not null, updated integer not null
  )`);
}

function roster(db: Database, id: string) {
  return db.query("select person, direct, inherited from participants where thread=?").all(id) as
    { person: string; direct: number; inherited: number }[];
}

export function changeParticipant(store: Store, db: Database, who: Identity, workspace: string,
  scope: string, id: string, person: string, add: boolean) {
  store.membership(who, workspace);
  const channel = scope === "channels";
  if (channel) {
    store.channel(who, workspace, id);
    store.membership(who, workspace, true);
    if (db.query("select 1 from channels where id=? and visibility='public'").get(id))
      throw new HttpError(409, "Everyone in the workspace has access.");
    if (person === who.userId) throw new HttpError(409, "Owner required");
  } else {
    const t = db.query(`select owner from threads join participants on thread=id
      where workspace=? and id=? and person=?`).get(workspace, id, who.userId) as Thread | null;
    if (!t) throw new HttpError(404, "not found");
    if (t.owner !== who.userId) throw new HttpError(403, "creator required");
    if (person === who.userId) throw new HttpError(409, "Creator required");
  }
  if (!db.query("select 1 from memberships where workspace_id=? and user_id=?").get(workspace, person))
    throw new HttpError(404, "not found");
  const recipients = new Set([person]);
  let changes: number;
  if (channel) {
    for (const row of db.query(`select person from channel_members where channel=?
      union select p.person from participants p join threads t on t.id=p.thread
      where t.channel=? and t.legacy=0`).all(id, id) as {person:string}[]) recipients.add(row.person);
    changes = db.run(add ? "insert or ignore into channel_members values (?,?,?,1)" :
      "delete from channel_members where channel=? and workspace=? and person=?", [id, workspace, person]).changes;
  } else {
    for (const p of roster(db, id)) recipients.add(p.person);
    // New direct grants on a restricted Phase 6 thread start at the next message.
    changes = db.run(add ? `insert or ignore into audience
      select id, workspace, ?, case when legacy then
        (select coalesce(max(seq),0)+1 from thread_messages where thread=id) else 1 end
      from threads where id=?` : "delete from audience where person=? and thread=?", [person, id]).changes;
  }
  return changes ? recipients : [];
}

export function threads(store: Store, db: Database, who: Identity, workspace: string,
  method: string, id: string | undefined, read: boolean, body: Body,
  invalidate: (person: string) => void) {
  store.membership(who, workspace);
  const me = who.userId;
  const visible = db.query(`select t.*, p.since, p.inherited, coalesce(r.seen,0) seen
    from threads t join participants p on p.thread=t.id
    left join thread_reads r on r.thread=t.id and r.person=p.person
    where t.workspace=? and p.person=? order by t.rowid`).all(workspace, me) as
    (Thread & { since: number; seen: number; inherited: number })[];
  if (method === "GET" && !id) return { threads: visible.map(t => {
    const members = roster(db, t.id);
    const project = db.query(`select model, case
      when r.state in ('starting','running') and r.version<>? then 'withheld'
      when r.state in ('starting','running') and r.updated<? then 'unavailable'
      else r.state end activity from channel_projects left join project_runs r using(thread)
      where thread=?`).get(t.version, Date.now()-12000, t.id) as {model: string; activity: string} | null;
    const messages = (db.query(`select seq, author, role, text, mentions, at, r.model,
      case when r.answer=m.seq and r.prompt>=? then r.prompt end as replyTo, r.failed
      from thread_messages m left join turns r on r.thread=m.thread and (r.answer=m.seq or r.prompt=m.seq)
      where m.thread=? and seq>=? order by seq`).all(t.since, t.id, t.since) as { mentions: string; at: number }[])
      .map(m => ({ ...m, mentions: JSON.parse(m.mentions) }));
    return {
      id: t.id, channel: t.inherited ? t.channel : undefined, owner: t.owner, legacy: !!t.legacy,
      project: project?.model, activity: project?.activity,
      created: t.created || messages[0]?.at || 0, version: t.version, seen: t.seen, people: members.map(p => p.person),
      direct: members.filter(p => p.direct).map(p => p.person),
      inherited: members.filter(p => p.inherited).map(p => p.person),
      messages,
    };
  }) };
  if (method !== "POST") throw new HttpError(404, "not found");
  if (!id) {
    const project = body.model !== undefined;
    if (typeof body.channel !== "string" || Object.keys(body).length !== (project ? 4 : 1) ||
        (project && (typeof body.model !== "string" || !/^[a-z0-9._-]{1,100}$/i.test(body.model) ||
          typeof body.prompt !== "string" || !body.prompt.trim())))
      throw new HttpError(400, "Choose a channel to start a session");
    store.channel(who, workspace, body.channel);
    const key = crypto.randomUUID();
    let ticket: string | undefined;
    db.transaction(() => {
      const at = Date.now();
      db.run("insert into threads values (?,?,?,?,1,0,?)", [key, workspace, body.channel as string, me, at]);
      if (project) {
        db.run("insert into channel_projects values (?,?)", [key, body.model as string]);
        db.run("insert into thread_messages values (?,1,?,'project-prompt',?,'[]',?)", [key, me, redact(body.prompt as string), at]);
        ticket = reserveProject(db, key, who.deviceId, 1, 1, body.requestId);
      }
    }).immediate();
    roster(db, key).forEach(p => invalidate(p.person));
    return { id: key, version: 1, ticket };
  }
  const t = visible.find(x => x.id === id);
  if (!t) throw new HttpError(404, "not found");
  if (read) {
    if (typeof body.seq !== "number" || body.seq < t.since ||
        !db.query("select 1 from thread_messages where thread=? and seq=?").get(t.id, body.seq))
      throw new HttpError(400, "invalid position");
    db.run(`insert into thread_reads values (?,?,?,?) on conflict(thread, person)
      do update set seen=max(seen, excluded.seen)`, [id, workspace, me, body.seq]);
    invalidate(me);
    return { ok: true };
  }
  const { text, role, mentions = [] } = body;
  const project = role === "project-prompt" && t.owner === me && t.inherited &&
    Array.isArray(mentions) && !mentions.length && db.query("select 1 from channel_projects where thread=?").get(t.id);
  if ((role !== "comment" && !project) || body.grant !== undefined) throw new HttpError(403, "Comments only");
  if (typeof text !== "string" || !text.trim() || !Array.isArray(mentions) || mentions.length > 20)
    throw new HttpError(400, "invalid message");
  const people = roster(db, id).map(p => p.person);
  if (t.version !== body.version || mentions.some(p => !people.includes(p)))
    throw new HttpError(409, "Check the session participants.");
  const ticket = db.transaction(() => {
    if (project && db.query(`select 1 from project_runs where thread=? and version=? and
      state in ('starting','running') and updated>?`).get(id, t.version, Date.now()-12000))
      throw new HttpError(409, "Wait for the current project turn.");
    const row = db.query(`insert into thread_messages select ?, coalesce(max(seq),0)+1, ?, ?, ?, ?, ?
      from thread_messages where thread=? returning seq`).get(id, me, role as string, project ? redact(text) : text,
        JSON.stringify([...new Set(mentions)]), Date.now(), id) as { seq: number };
    if (project) return reserveProject(db, id, who.deviceId, t.version, row.seq, body.requestId);
  }).immediate();
  people.forEach(invalidate);
  return { id, version: t.version, ticket };
}
