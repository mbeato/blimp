// Server-local identities only. This database never imports or reads personal Blimp state.
import { projectEvent } from "./projects";
import { startTurn, type Provider } from "./turns";
import { changeParticipant, installThreads, threads } from "./threads";
import { Database } from "bun:sqlite";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}
export type Identity = { userId: string; deviceId: string; name: string };
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const secret = (kind: "dev" | "inv") => `bc_${kind}_${randomBytes(32).toString("hex")}`;
export function displayName(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80)
    throw new HttpError(400, "name must be 1–80 characters");
  return value.trim();
}

export class Store {
  private db: Database;
  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const file = join(dir, "collaboration.sqlite");
    writeFileSync(file, "", { flag: "a", mode: 0o600 });
    chmodSync(file, 0o600);
    this.db = new Database(file);
    this.db.run("pragma foreign_keys = ON");
    this.db.run("pragma busy_timeout = 5000");
    this.db.run("pragma journal_mode = WAL");
    this.db.transaction(() => this.db.run(`
      create table if not exists users (id text primary key, name text not null);
      create table if not exists devices (
        id text primary key, user_id text not null references users(id),
        name text not null, token_hash text not null unique, revoked_at integer
      );
      create table if not exists browser_sessions (
        device_id text primary key references devices(id), expires_at integer not null
      );
      create table if not exists recovery_codes (
        user_id text primary key references users(id), digest text not null unique
      );
      create table if not exists passkeys (
        id text primary key, user_id text not null references users(id),
        public_key blob not null, counter integer not null, created_at integer not null
      );
      create table if not exists developers (
        user_id text primary key references users(id), digest text not null
      );
      create table if not exists enrollments (
        digest text primary key, user_id text not null references users(id), expires integer not null
      );
      create table if not exists workspaces (id text primary key, name text not null);
      create table if not exists memberships (
        workspace_id text not null references workspaces(id), user_id text not null references users(id),
        role text not null check (role in ('owner', 'member')), primary key (workspace_id, user_id)
      );
      create table if not exists invitations (
        id text primary key, workspace_id text not null references workspaces(id),
        secret_hash text not null unique, expires_at integer not null, used_at integer, revoked_at integer
      );
      create table if not exists channels (
        id text primary key, workspace_id text not null references workspaces(id),
        name text not null collate nocase, unique(workspace_id, name)
      );
      create table if not exists messages (
        channel_id text not null references channels(id), seq integer not null,
        author_id text not null references users(id), author_name text not null,
        text text not null, created_at integer not null, mentions text not null,
        primary key(channel_id, seq)
      );
      create table if not exists reads (
        user_id text not null references users(id), channel_id text not null, seq integer not null,
        primary key(user_id, channel_id), foreign key(channel_id, seq) references messages(channel_id, seq)
      );
      insert into channels (id, workspace_id, name)
        select lower(hex(randomblob(16))), id, 'general' from workspaces where true
        on conflict(workspace_id, name) do nothing;
    `))();
    installThreads(this.db);
    // Phase 7 rows are all explicit. Keep one effective roster so reads, mentions,
    // live shares and session version triggers see the same access changes.
    this.db.transaction(() => {
      if (this.db.query("select 1 from pragma_table_info('channels') where name='visibility'").get()) return;
      this.db.run(`
        alter table channels add column visibility text not null default 'private'
          check(visibility in ('public','private'));
        alter table channel_members add column explicit integer not null default 1 check(explicit in (0,1));
        create trigger public_join after insert on memberships begin
          insert into channel_members select id, new.workspace_id, new.user_id, 0 from channels
            where workspace_id=new.workspace_id and visibility='public';
        end;
      `);
    }).immediate();
  }
  project(ticket: string, body: Record<string, unknown>, notify: (workspace: string, person: string) => void) {
    return projectEvent(this.db, ticket, body, notify);
  }
  turn(who: Identity, workspace: string, id: string, body: Record<string, unknown>,
    provider: Provider, notify: (person: string) => void) {
    return startTurn(this, this.db, who, workspace, id, body, provider, notify);
  }
  threads(who: Identity, workspace: string, method: string, id: string | undefined, read: boolean,
    body: Record<string, unknown>, invalidate: (person: string) => void) {
    return threads(this, this.db, who, workspace, method, id, read, body, invalidate);
  }
  participant(who: Identity, workspace: string, scope: string, id: string, person: string, add: boolean) {
    return changeParticipant(this, this.db, who, workspace, scope, id, person, add);
  }
  close() { this.db.close(); }
  initialized() { return !!this.db.query("select 1 from users limit 1").get(); }

  bootstrap(name: string, workspaceName: string) {
    name = displayName(name);
    workspaceName = displayName(workspaceName);
    return this.db.transaction(() => {
      if (this.initialized()) throw new Error("already initialized");
      const user = { id: randomUUID(), name };
      this.db.run("insert into users values (?, ?)", [user.id, user.name]);
      const workspace = this.addWorkspace(user.id, workspaceName);
      return { user, workspace, ...this.addDevice(user.id, "Owner device") };
    }).immediate();
  }

  authenticate(token: string, browser = false): Identity {
    if (!/^bc_dev_[0-9a-f]{64}$/.test(token)) throw new HttpError(401, "unauthorized");
    const who = this.db.query(`
      select u.id as userId, u.name, d.id as deviceId from devices d
      join users u on u.id = d.user_id left join browser_sessions b on b.device_id=d.id
      where d.token_hash = ? and d.revoked_at is null
      and ((b.device_id is null and ?=0) or b.expires_at>?)
    `).get(hash(token), Number(browser), Date.now()) as Identity | null;
    if (!who) throw new HttpError(401, "unauthorized");
    return who;
  }
  active(who: Identity) {
    return !!this.db.query(`select 1 from devices d left join browser_sessions b on b.device_id=d.id
      where d.id = ? and d.user_id = ? and revoked_at is null and (b.device_id is null or b.expires_at>?)`)
      .get(who.deviceId, who.userId, Date.now());
  }
  membership(who: Identity, id: string, owner = false) {
    const member = this.db.query("select role from memberships where workspace_id = ? and user_id = ?")
      .get(id, who.userId) as { role: string } | null;
    if (!member) throw new HttpError(404, "not found");
    if (owner && member.role !== "owner") throw new HttpError(403, "owner required");
    return member;
  }
  canSubscribe(who: Identity, id: string) {
    return this.active(who) && !!this.db.query("select 1 from memberships where workspace_id = ? and user_id = ?")
      .get(id, who.userId);
  }
  me(who: Identity) {
    const workspaces = this.db.query(`
      select w.id, w.name, m.role from workspaces w join memberships m on m.workspace_id = w.id
      where m.user_id = ? order by w.id
    `).all(who.userId);
    return { user: { id: who.userId, name: who.name }, device: { id: who.deviceId }, workspaces };
  }
  private addWorkspace(userId: string, name: string) {
    const workspace = { id: randomUUID(), name };
    this.db.run("insert into workspaces values (?, ?)", [workspace.id, name]);
    this.db.run("insert into memberships values (?, ?, 'owner')", [workspace.id, userId]);
    this.addChannel(userId, workspace.id, "general", "public");
    return workspace;
  }
  ownsWorkspace(who: Identity) {
    return !!this.db.query("select 1 from memberships where user_id = ? and role = 'owner'").get(who.userId);
  }
  createWorkspace(who: Identity, name: unknown) {
    if (!this.ownsWorkspace(who))
      throw new HttpError(403, "owner required");
    const valid = displayName(name);
    return this.db.transaction(() => this.addWorkspace(who.userId, valid)).immediate();
  }
  workspace(who: Identity, id: string) {
    const { role } = this.membership(who, id);
    return { ...this.db.query("select id, name from workspaces where id = ?").get(id) as object, role };
  }
  channels(who: Identity, id: string) {
    const { role } = this.membership(who, id);
    return { channels: this.db.query(`
      select c.id, c.name, c.visibility,
        (select json_group_array(person) from channel_members where channel=c.id and explicit=1) as retained,
        coalesce(r.seq, 0) as readSeq,
        (select json_group_array(person) from channel_members where channel=c.id) as people,
        (select count(*) from messages m where m.channel_id = c.id
          and m.seq > coalesce(r.seq, 0) and m.author_id != ?) as unread
      from channels c join channel_members a on a.channel=c.id and a.person=? left join reads r on r.channel_id = c.id and r.user_id = ?
      where c.workspace_id = ? order by c.rowid
    `).all(who.userId, who.userId, who.userId, id).map(row => {
      const channel = row as { id: string; name: string; readSeq: number; unread: number; visibility: string; retained: string; people: string };
      return { ...channel, retained: role === "owner" ? JSON.parse(channel.retained) as string[] : undefined, people: JSON.parse(channel.people) as string[] };
    }) };
  }
  createChannel(who: Identity, id: string, value: unknown, visibility: unknown = "private") {
    this.membership(who, id, true);
    return this.addChannel(who.userId, id, value, visibility);
  }
  private addChannel(userId: string, id: string, value: unknown, visibility: unknown) {
    const channel = { id: randomUUID(), name: displayName(value), visibility };
    this.db.transaction(() => {
      if (!this.db.run("insert into channels (id,workspace_id,name) values (?, ?, ?) on conflict(workspace_id, name) do nothing",
        [channel.id, id, channel.name]).changes) throw new HttpError(409, "channel already exists");
      this.db.run("insert into channel_members values (?,?,?,1)", [channel.id, id, userId]);
      this.applyVisibility(id, channel.id, visibility);
    }).immediate();
    return channel;
  }
  setVisibility(who: Identity, workspace: string, channel: string, visibility: unknown) {
    this.channel(who, workspace, channel);
    this.membership(who, workspace, true);
    this.db.transaction(() => this.applyVisibility(workspace, channel, visibility)).immediate();
  }
  private applyVisibility(workspace: string, channel: string, visibility: unknown) {
    if (visibility !== "public" && visibility !== "private") throw new HttpError(400, "Choose Public or Private.");
    if (!this.db.run("update channels set visibility=? where id=? and visibility<>?",
      [visibility, channel, visibility]).changes) return;
    // Invalidate pending turns even when everyone currently has explicit access.
    this.db.run("update threads set version=version+1 where channel=? and legacy=0", [channel]);
    if (visibility === "public") {
      this.db.run(`insert or ignore into channel_members select ?, workspace_id, user_id, 0
        from memberships where workspace_id=?`, [channel, workspace]);
    } else {
      this.db.run("delete from channel_members where channel=? and explicit=0", [channel]);
    }
  }
  inChannel(who: Identity, workspace: string, channel: string) {
    return !!this.db.query("select 1 from channel_members where workspace=? and channel=? and person=?")
      .get(workspace, channel, who.userId);
  }
  channel(who: Identity, id: string, channelId: string) {
    this.membership(who, id);
    if (!this.inChannel(who, id, channelId))
      throw new HttpError(404, "not found");
  }
  people(who: Identity, id: string) {
    this.membership(who, id);
    return this.db.query(`
      select u.id, u.name from users u join memberships m on m.user_id = u.id
      where m.workspace_id = ? order by u.name, u.id
    `).all(id) as { id: string; name: string }[];
  }
  send(who: Identity, id: string, channelId: string, text: unknown, mentions: unknown = []) {
    this.channel(who, id, channelId);
    if (typeof text !== "string" || !text.trim() || text.length > 4000)
      throw new HttpError(400, "message must be 1–4000 characters");
    if (!Array.isArray(mentions) || mentions.length > 20 || mentions.some(v => typeof v !== "string"))
      throw new HttpError(400, "invalid mentions");
    const targets = [...new Set(mentions)].map(userId => {
      const person = this.db.query(`
        select u.id, u.name from users u join channel_members m on m.person = u.id
        where m.channel = ? and u.id = ?
      `).get(channelId, userId);
      if (!person) throw new HttpError(400, "invalid mentions");
      return person;
    });
    const createdAt = Date.now();
    const { seq } = this.db.query(`
      insert into messages (channel_id, seq, author_id, author_name, text, created_at, mentions)
      select ?, coalesce(max(seq), 0) + 1, ?, ?, ?, ?, ? from messages where channel_id = ?
      returning seq
    `).get(channelId, who.userId, who.name, text, createdAt, JSON.stringify(targets), channelId) as { seq: number };
    return { channelId, seq, authorId: who.userId, authorName: who.name, text, createdAt, mentions: targets };
  }
  history(who: Identity, id: string, channelId: string, after: string | null) {
    this.channel(who, id, channelId);
    const cursor = Number(after);
    if (after !== null && (!/^\d+$/.test(after) || !Number.isSafeInteger(cursor)))
      throw new HttpError(400, "invalid cursor");
    const rows = this.db.query(`
      select channel_id as channelId, seq, author_id as authorId, author_name as authorName,
        text, created_at as createdAt, mentions from messages
      where channel_id = ? and seq > ? order by seq limit 51
    `).all(channelId, cursor) as { mentions: string }[];
    return { messages: rows.slice(0, 50).map(row => ({ ...row, mentions: JSON.parse(row.mentions) })),
      more: rows.length > 50 };
  }
  read(who: Identity, id: string, channelId: string, seq: unknown) {
    this.channel(who, id, channelId);
    if (typeof seq !== "number" || !Number.isSafeInteger(seq) ||
        !this.db.query("select 1 from messages where channel_id = ? and seq = ?").get(channelId, seq))
      throw new HttpError(400, "invalid position");
    return this.db.query(`
      insert into reads values (?, ?, ?) on conflict(user_id, channel_id)
      do update set seq = max(reads.seq, excluded.seq) returning seq
    `).get(who.userId, channelId, seq) as { seq: number };
  }
  members(who: Identity, id: string) {
    this.membership(who, id, true);
    return { members: this.db.query(`
      select u.id, u.name, m.role from users u join memberships m on m.user_id = u.id
      where m.workspace_id = ? order by u.id
    `).all(id) };
  }
  removeMember(who: Identity, workspaceId: string, userId: string) {
    this.membership(who, workspaceId, true);
    const member = this.db.query("select role from memberships where workspace_id = ? and user_id = ?")
      .get(workspaceId, userId) as { role: string } | null;
    if (!member) throw new HttpError(404, "not found");
    if (member.role === "owner") throw new HttpError(409, "cannot remove the owner");
    this.db.run("delete from memberships where workspace_id = ? and user_id = ?", [workspaceId, userId]);
  }
  invite(who: Identity, workspaceId: string, lifetime: unknown = 86400) {
    this.membership(who, workspaceId, true);
    if (typeof lifetime !== "number" || !Number.isInteger(lifetime) || lifetime < 1 || lifetime > 604800)
      throw new HttpError(400, "expiresInSeconds must be 1–604800");
    const invitation = { id: randomUUID(), secret: secret("inv"), expiresAt: Date.now() + lifetime * 1000 };
    this.db.run("insert into invitations (id, workspace_id, secret_hash, expires_at) values (?, ?, ?, ?)",
      [invitation.id, workspaceId, hash(invitation.secret), invitation.expiresAt]);
    return invitation;
  }
  invitations(who: Identity, workspaceId: string) {
    this.membership(who, workspaceId, true);
    return { invitations: this.db.query(`select id, expires_at as expiresAt from invitations
      where workspace_id=? and used_at is null and revoked_at is null and expires_at>?
      order by expires_at desc`).all(workspaceId, Date.now()) };
  }
  previewInvite(value: unknown) {
    const info = typeof value === "string" && this.db.query(`select w.name, i.expires_at as expiresAt
      from invitations i join workspaces w on i.workspace_id=w.id where i.secret_hash=?
      and i.used_at is null and i.revoked_at is null and i.expires_at>?`).get(hash(value), Date.now());
    if (!info) throw new HttpError(400, "This invitation is invalid, expired or already used. Ask for a new one.");
    return info;
  }
  revokeInvite(who: Identity, workspaceId: string, id: string) {
    this.membership(who, workspaceId, true);
    if (!this.db.run("update invitations set revoked_at = ? where id = ? and workspace_id = ? and used_at is null and revoked_at is null",
      [Date.now(), id, workspaceId]).changes) throw new HttpError(404, "not found");
  }
  redeem(value: unknown, name: unknown, existing?: Identity) {
    const validName = existing ? existing.name : displayName(name);
    if (typeof value !== "string" || !/^bc_inv_[0-9a-f]{64}$/.test(value))
      throw new HttpError(400, "Invalid invitation for this server.");
    // The claim and every identity row commit together; another process cannot claim this invite.
    return this.db.transaction(() => {
      const now = Date.now();
      const invitation = this.db.query(`
        update invitations set used_at = ? where secret_hash = ? and used_at is null
        and revoked_at is null and expires_at > ? returning workspace_id as workspaceId
      `).get(now, hash(value), now) as { workspaceId: string } | null;
      if (!invitation) {
        const prior = this.db.query("select used_at from invitations where secret_hash=? and revoked_at is null")
          .get(hash(value)) as { used_at: number | null } | null;
        if (!prior) throw new HttpError(400, "Invalid invitation for this server.");
        throw new HttpError(400, prior.used_at === null ? "Invitation expired." : "Invitation already redeemed.");
      }
      if (existing) {
        const added = this.db.run("insert or ignore into memberships values (?, ?, 'member')",
          [invitation.workspaceId, existing.userId]);
        if (!added.changes) throw new HttpError(409, "already a member");
        return { user: { id: existing.userId, name: existing.name }, workspaceId: invitation.workspaceId };
      }
      const user = { id: randomUUID(), name: validName };
      this.db.run("insert into users values (?, ?)", [user.id, user.name]);
      this.db.run("insert into memberships values (?, ?, 'member')", [invitation.workspaceId, user.id]);
      return { user, workspaceId: invitation.workspaceId, ...this.addDevice(user.id, "First device") };
    }).immediate();
  }
  // Provisioned by the administrator after verifying the person and private OS account.
  bindDeveloper(userId: string) {
    const key = randomBytes(32).toString("hex");
    this.db.run("insert or replace into developers values (?, ?)", [userId, hash(key)]);
    return { userId, key };
  }
  developer(who: Identity, key: unknown) {
    return typeof key === "string" && !!this.db.query("select 1 from developers where user_id = ? and digest = ?")
      .get(who.userId, hash(key));
  }
  // Local administrator only. The printed code is never a reusable device token.
  enroll(userId: string) {
    const code = "dev-" + randomBytes(16).toString("hex");
    this.db.run("delete from enrollments where expires <= ? or user_id = ?", [Date.now(), userId]);
    this.db.run("insert into enrollments values (?, ?, ?)", [hash(code), userId, Date.now() + 600000]);
    return code;
  }
  enrollDevice(code: unknown, name = "Blimp Dev") {
    if (typeof code !== "string") throw new HttpError(400, "invalid device code");
    return this.db.transaction(() => {
      const user = this.db.query(`
        delete from enrollments where digest = ? and expires > ? returning user_id as id
      `).get(hash(code), Date.now()) as { id: string } | null;
      if (!user) throw new HttpError(400, "invalid or expired device code");
      const device = this.addDevice(user.id, name);
      return { ...device, user: this.me(this.authenticate(device.token)).user };
    }).immediate();
  }
  private addDevice(userId: string, name: string) {
    const device = { id: randomUUID(), name };
    const token = secret("dev");
    this.db.run("insert into devices (id, user_id, name, token_hash) values (?, ?, ?, ?)",
      [device.id, userId, name, hash(token)]);
    return { device, token };
  }
  browserSession(deviceId: string, expiresAt: number, name: string) {
    this.db.run("insert into browser_sessions values (?,?)", [deviceId, expiresAt]);
    this.db.run("update devices set name=? where id=?", [name, deviceId]);
  }
  recoveryCode(userId: string, replace = false) {
    const code = "recover-" + randomBytes(20).toString("hex");
    if (!replace && this.db.query("select 1 from recovery_codes where user_id=?").get(userId)) return;
    this.db.run("insert or replace into recovery_codes values (?,?)", [userId, hash(code)]);
    return code;
  }
  recover(code: unknown) {
    return this.db.transaction(() => {
      const user = typeof code === "string" && this.db.query(`delete from recovery_codes where digest=?
        returning user_id as id`).get(hash(code)) as { id: string } | null;
      if (!user) throw new HttpError(400, "Invalid or already used recovery code.");
      this.db.run("delete from enrollments where user_id=?", [user.id]);
      this.db.run("delete from passkeys where user_id=?", [user.id]);
      this.db.run("update devices set revoked_at=? where user_id=? and revoked_at is null", [Date.now(), user.id]);
      return this.addDevice(user.id, "Browser");
    }).immediate();
  }
  passkeys(who: Identity) {
    return this.db.query("select id, created_at as createdAt from passkeys where user_id=? order by created_at")
      .all(who.userId) as { id: string; createdAt: number }[];
  }
  registerPasskey(who: Identity, key: { id: string; publicKey: Uint8Array; counter: number }) {
    if (!this.active(who)) throw new HttpError(401, "unauthorized");
    if (!this.db.run("insert or ignore into passkeys values (?,?,?,?,?)",
      [key.id, who.userId, key.publicKey, key.counter, Date.now()]).changes)
      throw new HttpError(409, "This passkey is already registered.");
  }
  passkey(id: string) {
    return this.db.query("select id, user_id as userId, public_key as publicKey, counter from passkeys where id=?")
      .get(id) as { id: string; userId: string; publicKey: Uint8Array<ArrayBuffer>; counter: number } | null;
  }
  passkeyDevice(key: { id: string; counter: number; userId: string; publicKey: Uint8Array }, counter: number) {
    // Recheck revocation and counter after the asynchronous verification.
    return this.db.transaction(() => {
      const user = this.db.query(`update passkeys set counter=? where id=? and counter=? and user_id=?
        and public_key=? returning user_id as id`)
        .get(counter, key.id, key.counter, key.userId, key.publicKey) as { id: string } | null;
      if (!user) throw new HttpError(400, "Sign in again.");
      return this.addDevice(user.id, "Browser");
    }).immediate();
  }
  revokePasskey(who: Identity, id: string) {
    if (!this.db.run("delete from passkeys where id=? and user_id=?", [id, who.userId]).changes)
      throw new HttpError(404, "not found");
  }
  createDevice(who: Identity, name: unknown) { return this.addDevice(who.userId, displayName(name)); }
  devices(who: Identity) {
    return { devices: this.db.query(`select d.id, d.name, b.expires_at as expiresAt from devices d
      left join browser_sessions b on b.device_id=d.id where d.user_id=? and d.revoked_at is null
      and (b.device_id is null or b.expires_at>?) order by d.rowid desc`).all(who.userId, Date.now())
      .map(row => {
        const { id, name, expiresAt } = row as { id: string; name: string; expiresAt: number | null };
        return expiresAt ? { id, name, expiresAt } : { id, name };
      }) };
  }
  revokeDevice(who: Identity, id: string) {
    if (!this.db.run("update devices set revoked_at = ? where id = ? and user_id = ? and revoked_at is null",
      [Date.now(), id, who.userId]).changes) throw new HttpError(404, "not found");
  }
}
