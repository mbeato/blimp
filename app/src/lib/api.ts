// Typed client for blimpd (docs/DESIGN.md, "blimpd API"). One instance per connected server.

import type { Build, BuildTarget, SpecPair, SpecRun } from "../../../src/specTypes";
import type { ChatMessage } from "./chat";
import { isImage, resolvePath } from "./files";
import type { NowView, UsageView } from "./usage";

export type SessionState = "working" | "waiting" | "done" | "unknown";

// A port a program in a session listens on (blimpd's ports.ts). host: where it is on the server.
export type Port = { port: number; host: "127.0.0.1" | "::1"; session: string; pid: number; command: string };

// A tab of the server's browser (events `browser`): its folder, and the session that opened it.
// asleep: closed in the server's Chrome until it's woken (nobody used it for an hour).
export type BrowserTab = { id: string; folder: string; url: string; title: string; openedBy?: string; asleep?: boolean };

// A way to start a session (GET /kinds): claude, claude-glm, codex, shell, or one from the
// server's ~/.blimp/kinds.json. note: why it can't start, or Codex's sign-in.
export type Kind = { id: string; label: string; available: boolean; harness?: Harness; note?: string };

export type Harness = "claude" | "glm" | "codex" | "antigravity" | "shell" | "run" | "custom";
export type Pill = { harness: Harness; text: string };
export type OverlapKind = "same-checkout" | "file-overlap" | "merge-conflict";
export type Overlap = {
  with: string;
  withTitle: string;
  withHarness: Harness;
  withBranch?: string;
  kind: OverlapKind;
  files: string[];
  at: number;
};
export type RelevancePing = {
  id: string;
  from: string;
  fromTitle: string;
  fromHarness: Harness;
  fromBranch?: string;
  to: string;
  text: string;
  at: number;
  injectedAt?: number;
  dismissed?: boolean;
};
export type MarkerColor = "red" | "orange" | "yellow" | "green" | "blue" | "purple";
export type MarkerIcon = "star" | "bolt" | "bug" | "lock" | "flask" | "palette" | "rocket" | "pin";
export type Marker = { kind: "color"; value: MarkerColor } | { kind: "icon"; value: MarkerIcon };

export type SwitchHarness = "claude" | "glm" | "antigravity" | "codex";
export type SwitchState = "writing" | "swapping" | "failed";
export type SwitchMode = "in-place" | "handoff" | "direct";
export type EffortLevel = "low" | "medium" | "high" | "xhigh" | "max" | "ultra" | "persistent";
export type SwitchView = {
  state: SwitchState;
  targetKind: string;
  targetModel?: string;
  targetEffort?: EffortLevel;
  targetLabel: string;
  mode: SwitchMode;
  error?: string;
};
export type SwitchModelOption = {
  kind: string;
  model?: string;
  label: string;
  pill: string;
  efforts?: EffortLevel[];
};
export type SwitchModelGroup = {
  harness: SwitchHarness;
  label: string;
  options: SwitchModelOption[];
};

export type ChatCommand = {
  name: string;
  description: string;
  group: "command" | "skill";
  source?: string;
};

export type SessionCommands = {
  slash: boolean;
  bang: boolean;
  commands: ChatCommand[];
};

export type Session = {
  project?: string;
  name: string;
  kind: string; // a Kind's id ("codex-login" for Settings' Codex sign-in)
  harness?: Harness; // older blimpd: absent
  chat?: true; // its conversation can be shown as chat, on chatUrl's socket (older blimpd: absent)
  pill?: Pill; // older blimpd: absent
  marker?: Marker; // older blimpd, or unset: absent
  model?: string; // older blimpd, or none: absent
  effort?: string; // older blimpd, or none: absent
  label?: string; // the small label rows show for kinds other than Claude Code and a shell
  pid: number;
  clients: number;
  created: number; // unix seconds
  dir: string;
  cmd: string;
  sessionId?: string;
  transcript?: string; // its conversation's file on the server (older blimpd: absent)
  title: string;
  customTitle?: true; // The user named this session with /rename.
  localTitle?: string;
  status: string;
  waitingFor?: string;
  updatedAt?: number; // ms
  state: SessionState;
  stateSince?: number; // ms
  unread?: boolean; // Claude, agy, or Codex replied since this app or the phone last had it on screen (older blimpd: absent)
  seenAt?: number; // ms, newest reply seen across devices (older blimpd: absent)
  prompt?: Prompt; // what a waiting Claude asks, and since when
  note?: Note; // Haiku's note on its last turn (older blimpd, or names off: absent)
  jobs?: Job[]; // background work Claude started, running or ended in the last 30 min (older blimpd, or none: absent)
  context?: { used: number; limit: number }; // tokens in Claude's context window, and its size (older blimpd: absent)
  git?: { cwd: string; branch?: string }; // the folder and branch Claude's latest line was in (older blimpd: absent)
  // Continue in New Session: on the session that handed off, how it goes; on the new one, the session it
  // came from (older blimpd: absent).
  handoff?: Handoff;
  parent?: string;
  runnable?: string[]; // commands in Claude's latest reply, newest first, for the Run bar (older blimpd, or none: absent)
  runnableAt?: number; // ms, when that reply began: runs from before it are an older reply's (older blimpd: absent)
  run?: Run; // a run session's command and the Claude session it's for (older blimpd: absent)
  work?: Work; // its checkout, branch and pull requests (older blimpd: absent)
  assistant?: true; // the assistant's own session (blimpd's assistant.ts; older blimpd: absent)
  coordinator?: { workspace: string; channelId: string }; // on-demand channel coordinator (blimpd's coordinator.ts; older blimpd: absent)
  worker?: true; // started in its own worktree under the worker profile (older blimpd: absent)
  switch?: SwitchView; // in-chat model/tool switch status (blimpd's switcher.ts; older blimpd: absent)
  job?: AssistantJob; // a session the assistant started or messaged: why, and when (older blimpd, or none: absent)
  limit?: { until?: number }; // its turn stopped on a usage limit; until: when the limit resets (ms), if known (older blimpd: absent)
  siblingCount?: number; // other live sessions in the same git repo (blimpd's siblings.ts; older blimpd: absent)
  overlaps?: Overlap[]; // live file overlaps or branch merge conflicts with sibling sessions (older blimpd: absent)
  pings?: RelevancePing[]; // targeted semantic heads-ups from related sibling sessions (blimpd's pings.ts; older blimpd: absent)
  workspaceDir?: string; // parent repo root for linked git worktrees (older blimpd: absent)
  channelId?: string; // workspace channel id (older blimpd: absent)
  pinned?: true; // pinned inside its channel (older blimpd: absent)
  segmentIds?: string[]; // prior session IDs from in-chat model switches (older blimpd: absent)
};

// What a waiting Claude asks (blimpd's prompt.ts), and when the wait began (at, ms). kind: "permission", "question",
// "trust" (the folder trust question) or "other". An older blimpd sends less, so everything but kind may be absent.
// A permission's options are the stand-ins ["Yes", "No"] until blimpd has read the real ones off Claude's screen,
// about 2 s after at. answerable: blimpd can type the answer (POST /sessions/<name>/answer).
export type Question = { question: string; header?: string; multiSelect: boolean; preview?: true; options: { label: string; description?: string }[] };
export type Prompt = {
  kind: string;
  at?: number;
  answerable?: boolean;
  tool?: string;
  summary?: string;
  options?: string[];
  keys?: string[];
  input?: string; // the command or path it asks about
  plan?: string;
  risky?: boolean; // it can push, deploy, delete or force
  questions?: { question: string; header?: string; multiSelect?: boolean; preview?: true; options?: { label: string; description?: string }[] }[];
  folder?: string; // trust: the folder it asks about
};

// POST /sessions/<name>/answer: choice number pick (0-based), whose text is label, for the wait that began at at; or
// Esc (stop) while that wait is still up. blimpd types each id once, so a retry is safe.
export type AnswerBody = { id: string; at?: number; pick: number; label: string } | { id: string; stop: true; at?: number };

// Which session is on what (blimpd's work.ts). root: the checkout's top folder; worktree: a linked one.
// prs: the branch's newest 3 pull requests, any state. An open one's checks, review and conflict only when gh said.
export type Work = {
  branch?: string;
  root?: string;
  worktree?: boolean;
  main?: string; // for a linked worktree, the repo's main folder: the project it is
  prs?: { number: number; title: string; state: string; url: string; checks?: "pass" | "fail" | "pending"; review?: "approved" | "changes" | "required"; conflict?: true }[];
};

// writing: Claude is writing the handoff file. started: child (a session's name) was started reading
// file. failed: error says why.
export type Handoff = { state: "writing" | "started" | "failed"; child?: string; file?: string; error?: string; targetKind?: string };

// A command run from the Run bar (blimpd's runs.ts), in a session of its own: the Claude session it's for,
// the folder it runs in, and once it ended, when (ms) and its exit code.
export type Run = { command: string; parent: string; cwd: string; startedAt: number; endedAt?: number; exit?: number };

// Background work Claude started (blimpd's activity.ts): a Bash command run in the background, a Monitor,
// an async agent or a workflow. Times in ms; lastLine: a running bash job's or Monitor's last output line
// (at most every 10 s). exit: a command's exit code, once it ended.
export type Job = {
  id: string;
  kind: "bash" | "monitor" | "agent" | "workflow";
  label: string;
  startedAt: number;
  status: "running" | "done" | "failed" | "stopped";
  outputFile?: string;
  endedAt?: number;
  exit?: number;
  lastLine?: string;
  summary?: string;
};

// On a session the assistant started or messaged (blimpd's jobs.ts): why, in a few words, and when it last acted on
// it (ms).
export type AssistantJob = { reason: string; at: number };

export type RecentFolder = { dir: string; lastUsed: number };
// A secret given to sessions (GET /secrets): its name and when it was last saved (ms). Never its value.
export type Secret = { name: string; mtime: number };

// Shared MCP integrations (GET /integrations): write-only secrets.
export type IntegrationKind = "http" | "stdio";
export type IntegrationView =
  | { id: string; kind: "http"; enabled: boolean; url: string; hasBearerToken: boolean; headerNames: string[]; updatedAt: number }
  | { id: string; kind: "stdio"; enabled: boolean; command: string; args: string[]; envNames: string[]; updatedAt: number };
export type IntegrationInput =
  | { kind: "http"; enabled?: boolean; url: string; bearerToken?: string; clearBearerToken?: boolean; headers?: Record<string, string>; removeHeaders?: string[] }
  | { kind: "stdio"; enabled?: boolean; command: string; args?: string[]; env?: Record<string, string>; removeEnv?: string[] };
export type IntegrationTestResult = { ok: true; tools: number; names: string[] } | { ok: false; error: string };
// Haiku's note on a Claude session's last turn: done, still going, or asking you something.
export type Note = { status: "done" | "progress" | "question"; text: string; at: number };
export type Channel = { id: string; name: string; createdAt: number };
export type WorkspaceChannels = { channels: Channel[]; order?: string[] };
export type ThreadBinding = { workspace: string; channelId: string; pinned?: true; pinnedAt?: number; updatedAt: number };
export type CoordinatorMeta = { workspace: string; channelId: string; model?: string; updatedAt: number };
export type CoordinatorMessages = { name: string; running: boolean; model?: string; messages: ChatMessage[] };
export type ChannelsState = {
  workspaces: Record<string, WorkspaceChannels>;
  bindings: Record<string, ThreadBinding>;
  coordinators?: Record<string, CoordinatorMeta>;
};

export type JobSchedule =
  | { kind: "every"; minutes: number }
  | { kind: "cron"; expr: string }
  | { kind: "at"; at: number };

export type JobAction =
  | { kind: "shell"; command: string }
  | {
      kind: "prompt";
      prompt: string;
      harnessKind: string;
      model?: string;
      effort?: string;
      mode: "fresh" | "reuse";
      permission: "readonly" | "worker";
    };

export type JobStatus = "running" | "ok" | "attention" | "error";

export type ScheduledJob = {
  id: string;
  workspace: string;
  channelId: string;
  name: string;
  enabled: boolean;
  schedule: JobSchedule;
  action: JobAction;
  threadSessionId?: string;
  threadHarness?: Harness;
  createdAt: number;
  updatedAt: number;
  lastRunAt?: number;
  lastStatus?: JobStatus;
  nextRunAt?: number;
};

export type BotPost = {
  id: string;
  workspace: string;
  channelId: string;
  jobId: string;
  jobName: string;
  actionKind: "shell" | "prompt";
  status: JobStatus;
  startedAt: number;
  endedAt?: number;
  summary: string;
  command?: string;
  output?: string;
  exitCode?: number;
  threadSessionId?: string;
  threadHarness?: Harness;
  unread?: true;
  seenAt?: number;
};

export type SchedulesSnapshot = { schedules: ScheduledJob[]; runningIds: string[] };

export type Conversation = {
  sessionId: string;
  title: string;
  updatedAt: number;
  createdAt?: number;
  replyCount?: number;
  openingPrompt?: string;
  unread?: boolean;
  note?: Note;
  harness?: Harness;
  model?: string;
  pill?: Pill;
  marker?: Marker;
  channelId?: string;
  pinned?: true;
};
export type ActivityConversation = Conversation & { workspace: string };
export type RecentActivityResponse = { items: ActivityConversation[]; folders: RecentFolder[] };
export type DirEntry = { name: string; kind: "file" | "dir"; size: number; mtime: number };
export type DirListing = { path: string; real?: string; entries: DirEntry[] };
export type FileBody = { bytes: Uint8Array<ArrayBuffer>; mtime: number; contentType: string };

// A page a session showed (lib/visuals.ts): its copy's id, its title, and the session, folder and file it came from.
export type Visual = { id: string; title: string; session: string; dir: string; source: string; at: number };

// What the app needs to reach one blimpd: the local end of the tunnel and the token.
// version: blimpd's, from /health.
export type Conn = { privateSocket?: boolean; id: string; base: string; token: string; home: string; version?: string };

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public body: any = {},
  ) {
    super(message);
  }
}

function chatImagePath(source: string, dir: string, home: string): string | null {
  const src = decodeURIComponent(source.split(/[?#]/, 1)[0]);
  if (!isImage(src) || /^(?:[a-z][a-z0-9+.-]*:|\/\/)|[\x00-\x1f\\]/i.test(src)) return null;
  if (src.startsWith("/")) return src;
  if (src.startsWith("~/")) return home ? resolvePath(home, src.slice(2)) : null;
  return dir ? resolvePath(dir, src) : null;
}

export type AccountAction = "approve" | "clear" | "status" | "login" | "logout" | "submit" | "cancel";
export type AccountStatus = {
  state: "enroll" | "occupied" | "review" | "connected" | "login" | "missing" | "setup" | "mismatch" | "unverified" | "pending" | "failed" | "expired" | "offline" | "update" | "denied";
  email?: string; orgId?: string; clearable?: boolean; enroll?: boolean; url?: string; code?: string; attempt?: string;
};

export type NewsMode = "digest" | "articles" | "off";
export type NewsCard = {
  id: string;
  title: string;
  url: string;
  at: number;
  summary?: string;
  why?: string;
  sources: { name: string; thread?: string }[];
  related?: { name: string; url: string }[];
};
export type NewsChatLink = { name: string; url: string };
export type NewsChatMessage = {
  id: string;
  role: "user" | "assistant";
  text: string;
  at: number;
  cardId?: string;
  cardTitle?: string;
  links?: NewsChatLink[];
  interestsChanged?: { added: string[]; removed: string[] };
  error?: string;
};
export type NewsFeed = {
  on: boolean;
  digest?: boolean;
  cards: NewsCard[];
  saved: NewsCard[];
  history?: NewsCard[];
  messages?: NewsChatMessage[];
  interests?: string[];
  replying?: boolean;
  runs: Record<string, { at: number; ok: boolean; reason?: string; count?: number }>;
  next: number;
};

export class Api {
  constructor(private conn: Conn) {}

  private url(path: string, query: Record<string, string | number | undefined> = {}) {
    const u = new URL(path, this.conn.base);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) u.searchParams.set(k, String(v));
    return u.toString();
  }

  private async req(path: string, init: RequestInit & { query?: Record<string, string | number | undefined> } = {}) {
    const { query, ...rest } = init;
    const headers = new Headers(rest.headers);
    headers.set("Authorization", `Bearer ${this.conn.token}`);
    const res = await fetch(this.url(path, query), { ...rest, headers });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw new ApiError(res.status, body.error ?? `${res.status} ${res.statusText}`, body);
    }
    return res;
  }

  private async json<T>(path: string, init: Parameters<Api["req"]>[1] = {}): Promise<T> {
    return (await this.req(path, init)).json();
  }

  private post<T>(path: string, body: unknown): Promise<T> {
    return this.json(path, { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
  }

  health() {
    return this.json<{ version: string; home: string; owner?: string; workspace?: string; providerChanged?: boolean; projectProtocol?: number; projectResume?: boolean }>("/health",
      this.conn.privateSocket ? { redirect: "error", signal: AbortSignal.timeout(5000) } : {});
  }

  sessions() {
    return this.json<Session[]>("/sessions");
  }

  // The conversation is on screen: its replies so far are read, here and on the phone.
  async seen(sessionId: string) {
    await this.req("/seen", { method: "POST", body: JSON.stringify({ sessionId }), headers: { "Content-Type": "application/json" } });
  }

  projectAccount({ owner, workspace }: { owner: string; workspace: string }, kind: string, action: AccountAction,
    details: { code?: string; attempt?: string; ticket?: string; email?: string; orgId?: string }) {
    return this.json<AccountStatus>("/projects/account", {
      method: "POST", redirect: "error", cache: "no-store", signal: AbortSignal.timeout(25000),
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner, workspace, home: this.conn.home, kind, action, ...details }),
    });
  }

  checkProject(kind: string, model?: string, session?: Session) {
    return this.post("/projects/check", { kind, model, ...(session && {
      name: session.name, created: session.created, pid: session.pid, thread: session.project,
    }) });
  }

  resumeProject(thread: string) {
    return this.post("/projects/resume", { thread });
  }

  projectInput(session: Session, ticket: string, prompt: string, files: string[]) {
    const { name, created, pid } = session;
    return this.post("/projects/input", { name, created, pid, ticket, prompt, files });
  }

  createSession(body: {
    ticket?: string;
    dir: string;
    name?: string;
    resume?: string;
    kind?: string;
    model?: string;
    effort?: string;
    prompt?: string;
    channelId?: string;
  }) {
    return this.post<{ name: string }>(body.ticket ? "/projects" : "/sessions", body);
  }

  // Agent writes a handoff, then a new session in the folder reads it (same kind by default, or any
  // installed target kind/model/effort). 409 while the session asks something, or while one is being written.
  handoff(name: string, target?: { kind?: string; model?: string; effort?: string }) {
    return this.post<Handoff>(`/sessions/${encodeURIComponent(name)}/handoff`, target ?? {});
  }

  // Answers what a waiting Claude asks, without its terminal (Home's list). 409 with why in words ("the question
  // changed", "the session ended", "stopped: …"), which the ApiError's message carries; an older blimpd: 404.
  answer(name: string, body: AnswerBody) {
    return this.post<{ id: string }>(`/sessions/${encodeURIComponent(name)}/answer`, body);
  }

  kinds() {
    return this.json<Kind[]>("/kinds");
  }

  specs(parent: string) {
    return this.json<SpecRun[]>("/specs/" + encodeURIComponent(parent));
  }

  specChoices(parent: string) {
    return this.json<SpecPair[]>("/specs/" + encodeURIComponent(parent) + "/choices");
  }

  buildChoices(parent: string) {
    return this.json<{ target: BuildTarget; choices: SpecPair[] }>("/specs/" + encodeURIComponent(parent) + "/build");
  }

  startSpec(parent: string, id: string, pair: string, brief: string, build?: Build) {
    return this.post<SpecRun[]>("/specs/" + encodeURIComponent(parent), { id, pair, brief, build });
  }

  stopSpec(parent: string, id: string) {
    return this.post<SpecRun[]>("/specs/" + encodeURIComponent(parent) + "/stop", { id });
  }

  modelAdvice(job: string, writer: string) {
    return this.json<import("./modelAdvice").Advice>("/models/advice", {
      query: { job, writer }, cache: "no-store", redirect: "error", signal: AbortSignal.timeout(12000),
    });
  }

  models() {
    return this.json<{ groups: SwitchModelGroup[]; efforts?: Record<SwitchHarness, EffortLevel[]> }>("/models");
  }

  sessionCommands(name: string) {
    return this.json<SessionCommands>(`/sessions/${encodeURIComponent(name)}/commands`);
  }

  switchSession(
    name: string,
    body: { kind?: string; model?: string; effort?: EffortLevel; currentEffort?: string; skipHandoff?: boolean },
  ) {
    return this.post<SwitchView | { status: "unchanged" }>(`/sessions/${encodeURIComponent(name)}/switch`, body);
  }

  async cancelSwitch(name: string) {
    await this.req(`/sessions/${encodeURIComponent(name)}/switch`, { method: "DELETE" });
  }

  // Runs a command Claude handed over, for that Claude session: the new run session's name.
  run(session: string, command: string) {
    return this.post<{ name: string }>("/runs", { session, command });
  }

  // Types a run's exit code and last output lines into its Claude session (409 while Claude asks something).
  async sendRunResult(name: string) {
    await this.req(`/runs/${encodeURIComponent(name)}/send`, { method: "POST" });
  }

  // Whether the server has each key. Keys only ever go to it, never come back.
  keys() {
    return this.json<{ zai: boolean }>("/keys");
  }

  async setZaiKey(key: string) {
    await this.req("/keys/zai", { method: "PUT", body: JSON.stringify({ key }), headers: { "Content-Type": "application/json" } });
  }

  async removeZaiKey() {
    await this.req("/keys/zai", { method: "DELETE" });
  }

  news(mode?: NewsMode) {
    return this.json<NewsFeed>("/feed", mode && { method: "PUT", body: JSON.stringify({ mode }), headers: { "Content-Type": "application/json" } });
  }

  async readNews(ids: string[]) {
    await this.req("/feed/seen", { method: "POST", body: JSON.stringify({ ids }), headers: { "Content-Type": "application/json" } });
  }

  async saveNews(id: string, saved: boolean) {
    await this.req("/feed/saved", { method: "POST", body: JSON.stringify({ id, saved }), headers: { "Content-Type": "application/json" } });
  }

  chatNews(text: string, cardId?: string) {
    return this.post<NewsFeed>("/feed/chat", cardId ? { text, cardId } : { text });
  }

  retryNewsChat(retryId: string) {
    return this.post<NewsFeed>("/feed/chat", { retryId });
  }

  setNewsInterests(interests: string[]) {
    return this.json<NewsFeed>("/feed/interests", {
      method: "PUT",
      body: JSON.stringify({ interests }),
      headers: { "Content-Type": "application/json" },
    });
  }

  refreshNews() {
    return this.json<{ started: boolean; feed: NewsFeed }>("/feed/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
    });
  }

  // The assistant's switch: on, blimpd keeps its chat running; off ends it (its folder and conversations stay).
  async setAssistant(on: boolean) {
    await this.req("/assistant", { method: "PUT", body: JSON.stringify({ on }), headers: { "Content-Type": "application/json" } });
  }

  // Secrets given to sessions: names and when each was saved, never a value (older blimpd: 404).
  secrets() {
    return this.json<Secret[]>("/secrets");
  }

  // The value goes in the body only, once: never in a URL, and the server never sends it back.
  async setSecret(name: string, value: string) {
    await this.req(`/secrets/${encodeURIComponent(name)}`, { method: "PUT", body: JSON.stringify({ value }), headers: { "Content-Type": "application/json" } });
  }

  async removeSecret(name: string) {
    await this.req(`/secrets/${encodeURIComponent(name)}`, { method: "DELETE" });
  }

  // Types the session's Claude a note saying where the secret is (409 while Claude asks something).
  async tellSecret(name: string, session: string) {
    await this.req(`/secrets/${encodeURIComponent(name)}/tell`, { method: "POST", body: JSON.stringify({ session }), headers: { "Content-Type": "application/json" } });
  }

  // Shared MCP integrations (older blimpd: 404). Secrets go in via PUT only, never out.
  integrations() {
    return this.json<{ integrations: IntegrationView[] }>("/integrations");
  }

  saveIntegration(id: string, body: IntegrationInput) {
    return this.json<IntegrationView>(`/integrations/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
      headers: { "Content-Type": "application/json" },
    });
  }

  toggleIntegration(id: string, enabled: boolean) {
    return this.json<IntegrationView>(`/integrations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
      headers: { "Content-Type": "application/json" },
    });
  }

  async removeIntegration(id: string) {
    await this.req(`/integrations/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  testIntegration(id: string) {
    return this.json<IntegrationTestResult>(`/integrations/${encodeURIComponent(id)}/test`, { method: "POST" });
  }

  // Ends the session (zmx kill). Claude's conversation stays resumable.
  async endSession(name: string) {
    await this.req(`/sessions/${encodeURIComponent(name)}`, { method: "DELETE" });
  }

  recentFolders() {
    return this.json<RecentFolder[]>("/folders/recent");
  }

  recentActivity(limit?: number) {
    return this.json<RecentActivityResponse>("/activity/recent", {
      query: limit !== undefined ? { limit } : undefined,
    });
  }

  conversations(dir: string) {
    return this.json<Conversation[]>("/conversations", { query: { dir } });
  }

  pastMessages(dir: string, sessionId: string) {
    return this.json<ChatMessage[]>(`/conversations/${encodeURIComponent(sessionId)}/messages`, { query: { dir } });
  }

  channels(dir?: string) {
    return this.json<ChannelsState>("/channels", { query: dir !== undefined ? { dir } : undefined });
  }

  createChannel(dir: string, name: string) {
    return this.post<Channel>("/channels", { dir, name });
  }

  renameChannel(id: string, dir: string, name: string) {
    return this.json<Channel>(`/channels/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ dir, name }),
      headers: { "Content-Type": "application/json" },
    });
  }

  reorderChannels(dir: string, order: string[]) {
    return this.json<{ channels: Channel[] }>("/channels/order", {
      method: "PUT",
      body: JSON.stringify({ dir, order }),
      headers: { "Content-Type": "application/json" },
    });
  }

  async deleteChannel(id: string, dir: string) {
    await this.req(`/channels/${encodeURIComponent(id)}`, { method: "DELETE", query: { dir } });
  }

  coordinatorMessages(channelId: string, dir: string): Promise<CoordinatorMessages> {
    return this.json<CoordinatorMessages>(`/channels/${encodeURIComponent(channelId)}/coordinator/messages`, {
      query: { dir },
    });
  }

  wakeCoordinator(channelId: string, dir: string): Promise<{ name: string; woke: boolean; model?: string }> {
    return this.post<{ name: string; woke: boolean; model?: string }>(
      `/channels/${encodeURIComponent(channelId)}/coordinator/wake`,
      { dir },
    );
  }

  setCoordinatorModel(channelId: string, dir: string, model: string | null): Promise<{ model?: string }> {
    return this.json<{ model?: string }>(`/channels/${encodeURIComponent(channelId)}/coordinator/model`, {
      method: "PUT",
      body: JSON.stringify({ dir, model }),
      headers: { "Content-Type": "application/json" },
    });
  }

  moveThread(dir: string, key: string, channelId: string, sessionName?: string) {
    return this.json<ThreadBinding>("/threads/channel", {
      method: "PUT",
      body: JSON.stringify({ dir, key, channelId, ...(sessionName ? { sessionName } : {}) }),
      headers: { "Content-Type": "application/json" },
    });
  }

  pinThread(dir: string, key: string, pinned: boolean, opts?: { channelId?: string; sessionName?: string }) {
    return this.json<ThreadBinding>("/threads/pin", {
      method: "PUT",
      body: JSON.stringify({
        dir,
        key,
        pinned,
        ...(opts?.channelId ? { channelId: opts.channelId } : {}),
        ...(opts?.sessionName ? { sessionName: opts.sessionName } : {}),
      }),
      headers: { "Content-Type": "application/json" },
    });
  }

  schedules(dir?: string, channelId?: string): Promise<SchedulesSnapshot> {
    return this.json<SchedulesSnapshot>("/schedules", { query: { dir, channelId } });
  }

  createSchedule(body: {
    dir: string;
    channelId: string;
    name: string;
    enabled?: boolean;
    schedule: JobSchedule;
    action: JobAction;
  }): Promise<ScheduledJob> {
    return this.post<ScheduledJob>("/schedules", body);
  }

  updateSchedule(
    id: string,
    patch: { name?: string; enabled?: boolean; channelId?: string; schedule?: JobSchedule; action?: JobAction },
  ): Promise<ScheduledJob> {
    return this.json<ScheduledJob>(`/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(patch),
      headers: { "Content-Type": "application/json" },
    });
  }

  async deleteSchedule(id: string): Promise<void> {
    await this.req(`/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  runSchedule(id: string): Promise<{ post: BotPost }> {
    return this.json<{ post: BotPost }>(`/schedules/${encodeURIComponent(id)}/run`, { method: "POST" });
  }

  botPosts(opts?: { dir?: string; channelId?: string; limit?: number }): Promise<{ posts: BotPost[] }> {
    return this.json<{ posts: BotPost[] }>("/bot-posts", {
      query: opts ? { dir: opts.dir, channelId: opts.channelId, limit: opts.limit } : undefined,
    });
  }

  markBotPostsSeen(body: { dir?: string; channelId?: string; ids?: string[] }): Promise<{ count: number }> {
    return this.post<{ count: number }>("/bot-posts/seen", body);
  }

  async deleteBotPost(id: string): Promise<void> {
    await this.req(`/bot-posts/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  async setMarker(key: string, marker: Marker) {
    await this.req(`/markers/${encodeURIComponent(key)}`, {
      method: "PUT",
      body: JSON.stringify(marker),
      headers: { "Content-Type": "application/json" },
    });
  }

  async removeMarker(key: string) {
    await this.req(`/markers/${encodeURIComponent(key)}`, { method: "DELETE" });
  }

  // Dev sends the bearer only in the upgrade headers. Select the public
  // protocol so the response never reflects the credential.
  get protocols() {
    return this.conn.privateSocket ? ["blimp", "dev." + this.conn.token] : undefined;
  }

  wsUrl(path: string, query: Record<string, string | number> = {}) {
    const u = new URL(this.url(path, this.conn.privateSocket ? query : { ...query, token: this.conn.token }));
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    return u.toString();
  }

  attachUrl(name: string, cols: number, rows: number) {
    return this.wsUrl(`/sessions/${encodeURIComponent(name)}/attach`, { cols, rows });
  }

  eventsUrl() {
    return this.wsUrl("/events");
  }

  // A Claude session's conversation as chat messages, and a way to type into it (lib/chat.ts). draft: with the
  // live preview of the reply being written (an older blimpd ignores it).
  chatUrl(name: string) {
    return this.wsUrl(`/sessions/${encodeURIComponent(name)}/chat`, { draft: 1 });
  }

  // A live view of a server browser tab (lib/serverview.ts). Initial size rides in the query so
  // blimpd can start the screencast immediately (older blimpd ignores it and uses the size message).
  viewUrl(id: string, size?: { width: number; height: number; scale: number }) {
    return this.wsUrl(`/browser/tabs/${encodeURIComponent(id)}/view`, size ? { w: size.width, h: size.height, scale: size.scale } : {});
  }

  openBrowserTab(dir: string, url: string) {
    return this.json<{ id: string }>("/browser/tabs", { method: "POST", body: JSON.stringify({ dir, url }), headers: { "Content-Type": "application/json" } });
  }

  closeBrowserTab(id: string) {
    return this.req(`/browser/tabs/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  // Wakes a sleeping tab: the server opens its address again, as a tab with a new id.
  wakeBrowserTab(id: string) {
    return this.json<{ id: string }>(`/browser/tabs/${encodeURIComponent(id)}/wake`, { method: "POST" });
  }

  // The visual key: it reads visuals' pages and blimp's kit, and nothing else (blimpd's GET /visuals/key).
  async visualKey() {
    return (await this.json<{ key: string }>("/visuals/key")).key;
  }

  // A visual's page, with the key in its path and a / at its end, so the page's relative paths (blimp's kit/, the
  // files it came with) land in its own folder with the key: what VisualView's frame loads.
  visualUrl(key: string, id: string) {
    return new URL(`/visuals/${key}/${id}/`, this.conn.base).toString();
  }

  fsList(path: string) {
    return this.json<DirListing>("/fs/list", { query: { path } });
  }

  private previewRoute(path: string) {
    if (this.conn.home && path.startsWith(this.conn.home + "/")) return "/fs/file";
    return /^\/(?:private\/)?tmp\/.+\.(png|jpe?g|gif|webp)$/i.test(path) ? "/chat/temp-image" : "/fs/file";
  }

  async chatImage(source: string, dir: string, signal: AbortSignal): Promise<Blob | null> {
    const path = chatImagePath(source, dir, this.conn.home);
    if (!path) return null;
    const res = await this.req(this.previewRoute(path), { query: { path }, signal });
    return res.blob();
  }

  // Only an opened document can use the screenshot route, never its embedded assets.
  async fsRead(path: string, { allowTempImage = false } = {}): Promise<FileBody> {
    const route = allowTempImage ? this.previewRoute(path) : "/fs/file";
    const res = await this.req(route, { query: { path } });
    return {
      bytes: new Uint8Array(await res.arrayBuffer()),
      mtime: Number(res.headers.get("X-Blimp-Mtime") ?? 0),
      contentType: res.headers.get("Content-Type") ?? "application/octet-stream",
    };
  }

  // With baseMtime, a file changed on the server since it was read throws ApiError 409
  // (body.mtime is the server's). Without it the write overwrites ("Keep mine").
  async fsWrite(path: string, body: BodyInit, baseMtime?: number) {
    const res = await this.req("/fs/file", { method: "PUT", body, query: { path, baseMtime } });
    return (await res.json()) as { mtime: number };
  }

  // The browser build's download (the Mac app's goes through Rust: src-tauri/src/transfer.rs).
  fsDownload(path: string, signal?: AbortSignal) {
    return this.req("/fs/download", { query: { path }, signal });
  }

  // mode "new": 409 if the name is taken; "replace": over a file of that name.
  async fsUpload(path: string, body: Blob, mode: "new" | "replace", signal?: AbortSignal) {
    const res = await this.req("/fs/upload", { method: "PUT", body, query: { path, mode }, signal });
    return (await res.json()) as { size: number; mtime: number };
  }

    fsMkdir(path: string) {
    return this.post<{ path: string }>("/fs/mkdir", { path });
  }

  fsCreate(path: string) {
    return this.post<{ path: string; mtime: number }>("/fs/create", { path });
  }

  // A rename, or a move into another folder: 409 if `to` is there, 400 for a folder into itself.
  fsRename(from: string, to: string) {
    return this.post<{ path: string }>("/fs/rename", { from, to });
  }

  // A file, or a folder with everything in it. There is no trash on the server.
  async fsDelete(path: string) {
    await this.req("/fs/file", { method: "DELETE", query: { path } });
  }

  fsFiles(root: string) {
    return this.json<{ files: string[]; truncated: boolean }>("/fs/files", { query: { root } });
  }

  // Tokens and cost at API prices over the last `days` local days, or the local days `from` to `to` (tz: minutes
  // east of UTC), by day, account, model and project (lib/usage.ts). Older blimpd: 404; one from before dates
  // ignores from and to, and answers with no range.
  usage(range: { days: number } | { from: string; to: string }, tz: number, account?: string) {
    return this.json<UsageView>("/usage", { query: { ...range, tz, account } });
  }

  // The bottom bar's numbers: each account's limits, Codex's, and today's cost (older blimpd: 404).
  usageNow(tz: number) {
    return this.json<NowView>("/usage/now", { query: { tz } });
  }

  // Live conflict radar, sibling awareness & smart heads-up toggles (blimpd's siblings.ts / pings.ts; older blimpd: 404).
  siblings() {
    return this.json<{ on: boolean; pings?: boolean }>("/siblings");
  }

  async setSiblings(on: boolean) {
    await this.req("/siblings", { method: "PUT", body: JSON.stringify({ on }), headers: { "Content-Type": "application/json" } });
  }

  async setPings(pings: boolean) {
    await this.req("/siblings", { method: "PUT", body: JSON.stringify({ pings }), headers: { "Content-Type": "application/json" } });
  }

  async dismissPing(id: string) {
    await this.req(`/pings/${encodeURIComponent(id)}/dismiss`, { method: "POST" });
  }
}
